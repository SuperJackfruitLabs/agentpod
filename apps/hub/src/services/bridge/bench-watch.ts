/**
 * Watching a card's bench, from the hub — `fleet bench watch|unwatch CARD`.
 *
 * A workspace admin names a card. The hub finds the bench host's node and the card's stage from the
 * card's newest prepared checkpoint attempt (the node and selector the clearing sweep reclaims with,
 * bench-clearing.ts), and asks that node `bench.watch` or `bench.unwatch` for the caller's principal
 * (`agentpod:<user id>`). The node derives the bench from the card exactly as a prepare does, and
 * SuperBench enforces everything itself: the grant check, the coordinator's ceiling, expiry and the
 * read-only mount. The hub can only ever name its own cards.
 *
 * The caller's public key goes to the node; the private key never leaves the caller's machine. The
 * reply carries the certificate, which is public. No body or log line carries a token or a private
 * key, and logs name the certificate only by its fingerprint and the grant by its id.
 */
import { createHash } from "node:crypto";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  BENCH_UNWATCH_VERB,
  BENCH_WATCH_CAPABILITY,
  BENCH_WATCH_VERB,
  BenchCoordinatorPrepared,
  BenchUnwatchReply,
  BenchWatchRefusalCode,
  BenchWatchReply,
  type BenchUnwatchAdminRequest,
  type BenchUnwatchRequest,
  type BenchWatchAdminReply,
  type BenchWatchAdminRequest,
  type BenchWatchRequest,
} from "@agentpod/contract";

import { db } from "../../db/drizzle";
import { checkpointDispatches } from "../../db/schema/checkpoint-dispatch";
import { nodes } from "../../db/schema/nodes";
import { createLogger } from "../../utils/logger";
import { connectionManager, request as nodeRequest } from "../broker";
import { logAdminAction, type LogAdminActionInput } from "../../models/admin-audit-log";
import { parseCheckpointJSON } from "./checkpoint-json";
import { checkedCheckpointAttempt } from "./checkpoint-ledger";

const log = createLogger("bench-watch");

const WATCH_TIMEOUT_MS = 60_000;

/**
 * Which card's bench, on which node: the selector the node derives the bench key from. `benchKey` and
 * `benchId` are the bench the attempt was prepared in, read from its retained prepare, for the audit row.
 */
export interface WatchTarget { nodeId: string; tenantId: string; boardId: string; stationId: string; cardId: string;
  benchKey?: string; benchId?: string }

/** A user id that can stand in a SuperBench principal after `agentpod:`. */
const WATCH_USER = /^[A-Za-z0-9._@+-]{1,118}$/;
/** The principal a person watches as. Callers check `WATCH_USER` first (watchCardBench refuses 400). */
export const watchPrincipal = (userId: string) => `agentpod:${userId}`;

export const NODE_TOO_OLD_TO_WATCH = "the bench host's node is too old to relay watching; run fleet nodes update";

// ── which bench ─────────────────────────────────────────────────────────────

/** What a checked attempt says about where its bench is. */
export interface WatchAttemptFacts {
  request: { identity: { card_id: string; station_id: string } };
  profile: { target: { node_id: string } };
  /** The bench the attempt was prepared in, when its retained prepare names one. */
  bench?: { key: string; id: string };
}

/** One prepared attempt of the card: the row's own fields, and the ledger's check of it (throws on a row that fails it). */
export interface WatchCandidate { tenantId: string; boardId: string; attemptId: string; createdAt: Date; check(): WatchAttemptFacts }

export interface TargetDeps {
  /** The tenant's prepared attempts whose prepare request names the card, in any order. */
  candidates(tenantId: string, cardId: string): Promise<WatchCandidate[]>;
}

/** The bench a retained prepare names (`binding.bench_key`, `binding.bench_id`), when it parses. */
function preparedBench(prepared: string | null): { key: string; id: string } | undefined {
  if (!prepared) return undefined;
  try {
    const parsed = BenchCoordinatorPrepared.safeParse(parseCheckpointJSON(new TextEncoder().encode(prepared)));
    return parsed.success ? { key: parsed.data.binding.bench_key, id: parsed.data.binding.bench_id } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Rows are matched on the prepare request's text, never by casting it to JSON in SQL: one unreadable
 * row anywhere in the workspace would fail that query for every card. The hub writes the request as
 * compact JSON (checkpoint-ledger.ts), and every match is then checked by the ledger's own parser.
 */
async function preparedAttemptsOf(tenantId: string, cardId: string): Promise<WatchCandidate[]> {
  const needle = JSON.stringify({ card_id: cardId }).slice(1, -1);
  const rows = await db.select().from(checkpointDispatches).where(and(eq(checkpointDispatches.tenantId, tenantId),
    isNotNull(checkpointDispatches.prepared), sql`position(${needle} in ${checkpointDispatches.prepareRequest}) > 0`))
    .orderBy(desc(checkpointDispatches.createdAt), desc(checkpointDispatches.attemptId));
  return rows.map((row) => ({ tenantId: row.tenantId, boardId: row.boardId, attemptId: row.attemptId, createdAt: row.createdAt,
    check: () => {
      const attempt = checkedCheckpointAttempt(row);
      const bench = preparedBench(row.prepared);
      return { request: attempt.request, profile: attempt.profile, ...(bench ? { bench } : {}) };
    } }));
}

const newestFirst = (a: WatchCandidate, b: WatchCandidate) =>
  b.createdAt.getTime() - a.createdAt.getTime() || (b.attemptId > a.attemptId ? 1 : b.attemptId < a.attemptId ? -1 : 0);

/**
 * The bench of the card's newest prepared attempt: its station and the node that serves its profile
 * (`profile.target.node_id`, as the clearing sweep reclaims). Fails closed: when that newest row does
 * not pass the ledger's checks the card has no bench to watch, and an older attempt never stands in.
 * A row that only mentions the card, and whose checked request names another, is skipped.
 */
export async function cardWatchTarget(tenantId: string, cardId: string,
  deps: TargetDeps = { candidates: preparedAttemptsOf }): Promise<WatchTarget | undefined> {
  const candidates = (await deps.candidates(tenantId, cardId)).filter((c) => c.tenantId === tenantId).toSorted(newestFirst);
  for (const candidate of candidates) {
    let facts: WatchAttemptFacts;
    try { facts = candidate.check(); } catch (error) {
      log.warn("the card's newest checkpoint attempt does not pass its checks; its bench cannot be watched", { tenantId, cardId,
        attemptId: candidate.attemptId, error: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
    if (facts.request.identity.card_id !== cardId) continue;
    return { nodeId: facts.profile.target.node_id, tenantId, boardId: candidate.boardId, stationId: facts.request.identity.station_id, cardId,
      ...(facts.bench ? { benchKey: facts.bench.key, benchId: facts.bench.id } : {}) };
  }
  return undefined;
}

// ── asking the node ─────────────────────────────────────────────────────────

export interface WatchDeps {
  target(tenantId: string, cardId: string): Promise<WatchTarget | undefined>;
  /** The node's advertised capabilities, or undefined for a node not in this workspace. */
  capabilities(tenantId: string, nodeId: string): Promise<string[] | undefined>;
  online(nodeId: string): boolean;
  request: typeof nodeRequest;
  /** The workspace audit log (`logAdminAction`). */
  audit(entry: LogAdminActionInput): Promise<string>;
}

async function capabilitiesOf(tenantId: string, nodeId: string): Promise<string[] | undefined> {
  const [n] = await db.select({ capabilities: nodes.capabilities }).from(nodes)
    .where(and(eq(nodes.tenantId, tenantId), eq(nodes.id, nodeId)));
  return n ? (Array.isArray(n.capabilities) ? n.capabilities : []) : undefined;
}

export const watchDeps: WatchDeps = {
  target: (tenantId, cardId) => cardWatchTarget(tenantId, cardId),
  capabilities: capabilitiesOf,
  online: (nodeId) => connectionManager.isOnline(nodeId),
  request: nodeRequest,
  audit: logAdminAction,
};

/** The audit row's ids: never a key, a certificate, a fingerprint or a host's address. */
const auditIds = (t: WatchTarget, principal: string) => ({ boardId: t.boardId, stationId: t.stationId, nodeId: t.nodeId,
  benchKey: t.benchKey ?? null, benchId: t.benchId ?? null, principal });

export interface WatchResult { status: 200 | 400 | 403 | 404 | 409 | 502 | 503; body: Record<string, unknown> }

const refusal = (status: WatchResult["status"], error: string, code?: string): WatchResult =>
  ({ status, body: { error, ...(code ? { code } : {}) } });

/** A node's refusal as the admin route answers it (F21). */
function refused(code: string): WatchResult {
  const known: Record<BenchWatchRefusalCode, WatchResult> = {
    invalid: refusal(400, "the bench host's node refused the request as invalid", "invalid"),
    // Not the caller's permission (the admin guard decided that): the bench host's own rules refused.
    forbidden: refusal(403, "the card's bench has no labels yet (it was created before its bench host recorded labels) and must be " +
      "re-created before it can be watched; or the bench host's coordinator ceiling does not cover it, or more hours were asked " +
      "than its max_grant_hours allows", "forbidden"),
    not_found: refusal(404, "the bench host has no bench for this card", "not_found"),
    conflict: refusal(409, "the bench host refused the change as a conflict; try again", "conflict"),
    unsupported: refusal(409, "the bench host cannot relay watching for this card's stage, or its SuperBench predates watching; " +
      "update it (fleet nodes update) and retry", "unsupported"),
    watchers_off: refusal(409, "watching is off on this bench host", "watchers_off"),
    unavailable: refusal(503, "the bench host is unavailable; try again", "unavailable"),
  };
  const closed = BenchWatchRefusalCode.safeParse(code);
  return closed.success ? known[closed.data] : refusal(502, `the bench host's node refused: ${code}`, code);
}

/** A refusal whose code the contract does not know: still a refusal, answered 502 with its code. */
const UnknownRefusal = z.object({ state: z.literal("refused"), code: z.string().regex(/^[a-z_]{1,64}$/) });

type Asked =
  | { ok: true; target: WatchTarget; data: unknown }
  | { ok: false; result: WatchResult };

/** Find the card's bench, check its node can be asked, and ask it one verb. */
async function ask(tenantId: string, cardId: string, verb: string, params: (t: WatchTarget) => unknown, deps: WatchDeps): Promise<Asked> {
  const target = await deps.target(tenantId, cardId);
  if (!target) return { ok: false, result: refusal(404, "no bench for this card") };
  const caps = await deps.capabilities(tenantId, target.nodeId);
  if (caps === undefined) return { ok: false, result: refusal(404, `the card's bench node ${target.nodeId} is not in this workspace`) };
  if (!caps.includes(BENCH_WATCH_CAPABILITY)) return { ok: false, result: refusal(409, NODE_TOO_OLD_TO_WATCH, "node_too_old") };
  if (!deps.online(target.nodeId)) return { ok: false, result: refusal(503, `the bench host's node ${target.nodeId} is offline`) };
  const res = await deps.request(target.nodeId, verb, params(target), { timeoutMs: WATCH_TIMEOUT_MS });
  if (!res.ok) {
    const error = res.error ?? `${verb} failed`;
    const gone = error === "node offline" || error === "node disconnected";
    return { ok: false, result: refusal(gone ? 503 : 502, `the bench host's node did not answer: ${error}`) };
  }
  return { ok: true, target, data: res.data };
}

/** The certificate's SSH fingerprint (`SHA256:` and unpadded base64), so a log can name it without carrying it. */
export function certificateFingerprint(certificate: string): string {
  const blob = certificate.split(" ")[1] ?? "";
  return "SHA256:" + createHash("sha256").update(Buffer.from(blob, "base64")).digest("base64").replace(/=+$/, "");
}

/** `POST /api/admin/bench/watch`: a read-only certificate for the card's bench, for the caller's public key. */
export async function watchCardBench(userId: string, tenantId: string, req: BenchWatchAdminRequest,
  deps: WatchDeps = watchDeps): Promise<WatchResult> {
  if (!WATCH_USER.test(userId)) return refusal(400, "this user id cannot name a watcher principal");
  const principal = watchPrincipal(userId);
  const asked = await ask(tenantId, req.cardId, BENCH_WATCH_VERB, (t): BenchWatchRequest => ({ tenant_id: t.tenantId,
    board_id: t.boardId, station_id: t.stationId, card_id: t.cardId, principal, public_key: req.publicKey, grant_hours: req.hours }), deps);
  if (!asked.ok) return asked.result;
  const facts = { tenantId, cardId: req.cardId, nodeId: asked.target.nodeId, principal };
  const reply = BenchWatchReply.safeParse(asked.data);
  if (!reply.success) {
    const other = UnknownRefusal.safeParse(asked.data);
    log.warn("a watch was not granted", { ...facts, error: other.success ? other.data.code : "the node's answer was not a watch reply" });
    return other.success ? refused(other.data.code) : refusal(502, "the bench host's node answered with something that is not a watch reply");
  }
  if (reply.data.state === "refused") {
    log.info("a watch was not granted", { ...facts, code: reply.data.code });
    return refused(reply.data.code);
  }
  const c = reply.data.credential;
  // Audited before the certificate is handed back. If the audit write throws, the certificate is never
  // returned; the grant then stands unaudited until its expiry, but nothing can use it without the certificate.
  await deps.audit({ tenantId, adminUserId: userId, action: "bench_watch", targetResourceId: req.cardId, targetResourceType: "card",
    details: { ...auditIds(asked.target, principal), grantIds: [c.grant_id], hours: req.hours, grantExpiresAt: reply.data.grant_expires_at } });
  log.info("a watcher certificate was issued", { ...facts, grantId: c.grant_id, certificate: certificateFingerprint(c.certificate),
    validBefore: c.valid_before, grantExpiresAt: reply.data.grant_expires_at });
  const body: BenchWatchAdminReply = { certificate: c.certificate, user: c.user, address: c.address, hostKey: c.host_key,
    hostKeyFingerprint: c.host_key_fingerprint, workingDirectory: c.working_directory, validBefore: c.valid_before,
    grantId: c.grant_id, grantExpiresAt: reply.data.grant_expires_at, principal: c.principal };
  return { status: 200, body };
}

/** `POST /api/admin/bench/unwatch`: remove the caller's grants on the card's bench. */
export async function unwatchCardBench(userId: string, tenantId: string, req: BenchUnwatchAdminRequest,
  deps: WatchDeps = watchDeps): Promise<WatchResult> {
  if (!WATCH_USER.test(userId)) return refusal(400, "this user id cannot name a watcher principal");
  const principal = watchPrincipal(userId);
  const asked = await ask(tenantId, req.cardId, BENCH_UNWATCH_VERB, (t): BenchUnwatchRequest => ({ tenant_id: t.tenantId,
    board_id: t.boardId, station_id: t.stationId, card_id: t.cardId, principal }), deps);
  if (!asked.ok) return asked.result;
  const facts = { tenantId, cardId: req.cardId, nodeId: asked.target.nodeId, principal };
  const reply = BenchUnwatchReply.safeParse(asked.data);
  if (!reply.success) {
    const other = UnknownRefusal.safeParse(asked.data);
    log.warn("an unwatch did not complete", { ...facts, error: other.success ? other.data.code : "the node's answer was not an unwatch reply" });
    return other.success ? refused(other.data.code) : refusal(502, "the bench host's node answered with something that is not an unwatch reply");
  }
  // The node names no grant ids it removed, only how many: the row records the count.
  if (reply.data.removed > 0)
    await deps.audit({ tenantId, adminUserId: userId, action: "bench_unwatch", targetResourceId: req.cardId, targetResourceType: "card",
      details: { ...auditIds(asked.target, principal), outcome: reply.data.state,
        ...(reply.data.state === "refused" ? { code: reply.data.code } : {}), removed: reply.data.removed } });
  if (reply.data.state === "refused") {
    log.warn("an unwatch did not complete", { ...facts, code: reply.data.code, removed: reply.data.removed });
    const out = refused(reply.data.code);
    return { status: out.status, body: { ...out.body, removed: reply.data.removed } };
  }
  log.info("a card's watch grants were removed", { ...facts, removed: reply.data.removed });
  return { status: 200, body: { removed: reply.data.removed } };
}
