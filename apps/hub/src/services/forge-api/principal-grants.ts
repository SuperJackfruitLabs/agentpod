/**
 * Per-principal forge tokens on a node's own broker: the reconcile sweep's pre-pass.
 *
 * A node that runs one broker for all its agents (the node is the fence) holds one minted token per
 * agent, each scoped to what that agent's access grants allow on the forge. This pass keeps those
 * grants (`target: "node-broker"`, keyed by node and principal) equal to what is wanted:
 *
 *   wanted = active principals with a forge account (`accounts.forge`) and a non-empty
 *            `expandForgeAccess(...).read`, on each node that seats them and answers
 *            `forge.api.status` (target node-broker) with `registered: true` and a key.
 *   seats  = the node of the principal's station, and the bench host's node of every remote bench
 *            stage the principal occupies (`bench_stages.execution = 'remote'`, its profile's
 *            `occupantPrincipalId`, node `bench_node_id`) while its station still has that occupant at
 *            the profile's occupancy epoch: SuperBench pushes the stage's cards as that agent through
 *            the bench host's broker. Each seat is its own grant, with the same repositories and
 *            preset; removing the stage, or re-staffing its station, revokes only the bench host's.
 *   repositories = the read set (read ∪ propose), sorted; preset = `pull-requests` if the agent
 *   may propose anywhere, else `read` (Forgejo scopes are per token, not per repository; the
 *   broker's grants and the forge's team fence still bound each repository).
 *
 * Through the existing lifecycle only: a new grant is created (the forge account ensured), minted,
 * sealed to the node broker's key, delivered with its principal, then verified; a changed repo set
 * or preset ROTATES (the new generation minted, delivered and verified before the old is revoked);
 * a principal no longer wanted on that node (suspended, lost its grants or account, left the node,
 * or the node's broker is no longer registered) is REVOKED. A node that cannot be asked right now
 * (offline) is left as it is.
 *
 * Any failure to read the organization plane or the forge changes NOTHING this sweep (a fixed,
 * secret-free reason is logged and reported); so does an empty principal list while node-broker
 * grants exist (an empty answer is indistinguishable from a plane that lost its agents).
 *
 * The same-user acknowledgement is recorded as `system:spec-node-fence` (spec ruling: a per-agent
 * token never exceeds what the node's shared credential already allows on that node). Station
 * grants are never read or touched here. Gated by hub env `FORGE_PRINCIPAL_GRANTS=1` (and a forge
 * config and `FORGE_SYNC_ORG`): `principalGrantsFromEnv` returns null otherwise and the sweep then
 * does nothing at all for node-broker grants.
 */
import type { ForgeApiPreset } from "@agentpod/contract";
import { and, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";

import type { OrgPlaneClient } from "../../auth/org-plane/client";
import type { AccessGrants } from "../../auth/org-plane/access-grants";
import { benchStages } from "../../db/schema/bench-stages";
import { stationForgeApiGrants as g } from "../../db/schema/forge-api-grants";
import { stations } from "../../db/schema/stations";
import { createLogger } from "../../utils/logger";
import { recordAudit } from "../audit";
import { ensureAgentUser, type ForgeConfig } from "../forge";
import { expandForgeAccess, readForgeRepos } from "../forge-sync";
import { ForgeApiGrantError } from "./errors";
import { nextGeneration } from "./generation";
import { sameList, scrub, untrusted } from "./grant-common";
import { advance } from "./grant-mint";
import { nodeBrokerStatus, type NodeBrokerStatus } from "./grant-node";
import { revokeGrant } from "./grant-revoke";
import { rotateGrant } from "./grant-rotate";
import { rotationOf } from "./grant-rotation-state";
import type { DeliveryTarget, ForgeApiDeps, Grant } from "./grant-types";
import { verifyGrant } from "./grant-verify";

const log = createLogger("forge-api-principal-grants");

/** Who node-broker grants are recorded as created, acknowledged and changed by. */
const AUDIT_ACTOR = "system:forge-reconcile";
/** The same-user acknowledgement a node-broker grant carries (spec ruling: the node is the fence). */
export const NODE_FENCE_ACK = "system:spec-node-fence";
const PROVIDER = "forgejo" as const;

export interface PrincipalGrantSource {
  /** The configured forge's origin: every node-broker token is minted there. */
  instance: string;
  plane: () => Pick<OrgPlaneClient, "listPrincipals" | "accessGrants">;
  /** The forge organization's repositories with their `agents-closed` flag (forge-sync's read). */
  repos: () => Promise<{ name: string; closed: boolean }[]>;
  /** Make sure the agent's forge account exists before a first mint (`ensureAgentUser`). */
  ensureAccount: (login: string) => Promise<void>;
}

export interface PrincipalGrantsReport {
  outcome: "applied" | "skipped";
  reason?: "accounts-unreadable" | "forge-unreadable" | "no-principals";
  created: string[];
  rotated: string[];
  revoked: string[];
  /** Nodes that could not be asked (offline, or no clear answer): their grants were left as they are. */
  unknownNodes: string[];
  /**
   * Principals whose grant failed FAILURES_BEFORE_HOLD times in a row at the same scope and node
   * key: left revoked (the node's shared credential applies) until either changes.
   */
  held: { principal: string; nodeId: string; failures: number }[];
  errors: { grantId: string; principal: string; nodeId: string; error: string }[];
}

/**
 * The source for a hub, or null — and then nothing happens — unless `FORGE_PRINCIPAL_GRANTS` is
 * exactly "1", the forge admin credential is configured and `FORGE_SYNC_ORG` names the organization.
 */
export function principalGrantsFromEnv(
  vars: Record<string, string | undefined>,
  forge: ForgeConfig | null,
  plane: () => Pick<OrgPlaneClient, "listPrincipals" | "accessGrants">,
): PrincipalGrantSource | null {
  const org = vars.FORGE_SYNC_ORG?.trim();
  if (vars.FORGE_PRINCIPAL_GRANTS?.trim() !== "1" || !forge || !org) return null;
  return {
    instance: new URL(forge.baseUrl).origin,
    plane,
    repos: () => readForgeRepos(forge, org),
    ensureAccount: async (login) => {
      await ensureAgentUser(forge, login);
    },
  };
}

type Wanted = { account: string; repositories: string[]; preset: ForgeApiPreset };
/** A wanted principal on its node, with what it should hold there. */
type Seat = Wanted & { nodeId: string; tenantId: string; principal: string };
type Deps = ForgeApiDeps & { nodeId?: string; isNodeOnline: (nodeId: string) => boolean; principalFailures?: PrincipalFailureTracker };

/** Consecutive failed grants (same scope, same node broker key) after which no new one is made. */
export const FAILURES_BEFORE_HOLD = 3;
/**
 * Per (node, principal): how many grants in a row ended `failed` at this signature (scope and the
 * node broker's key). In memory, per hub process: a restart forgets it, which only costs attempts.
 */
export type PrincipalFailureTracker = Map<string, { sig: string; count: number }>;
export const createPrincipalFailureTracker = (): PrincipalFailureTracker => new Map();
const defaultFailures = createPrincipalFailureTracker();
const failureSig = (want: Wanted, publicKey: string) => JSON.stringify([want.repositories, want.preset, publicKey]);

const pairKey = (nodeId: string, principal: string) => JSON.stringify([nodeId, principal]);
/** The per-(node, principal) key the generation counter and the station live index key on. */
export const nodeBrokerSnapshot = (nodeId: string, principal: string) => `node-broker:${nodeId}:${principal}`;

/** Read both sources; null (and a reason) when either cannot be read. */
async function readSources(
  src: PrincipalGrantSource,
): Promise<{ grants: AccessGrants; repos: { name: string; closed: boolean }[] } | { reason: "accounts-unreadable" | "forge-unreadable" }> {
  let grants: AccessGrants;
  try {
    const plane = src.plane();
    const ids = (await plane.listPrincipals("agent")).map((p) => p.id);
    grants = ids.length ? await plane.accessGrants(ids) : { policyVersion: null, generatedAt: new Date().toISOString(), principals: [] };
  } catch (err) {
    log.warn("forge principal grants: the organization plane could not be read; nothing changes", { reason: untrusted(scrub(err)) });
    return { reason: "accounts-unreadable" };
  }
  try {
    return { grants, repos: await src.repos() };
  } catch (err) {
    log.warn("forge principal grants: the forge could not be read; nothing changes", { reason: untrusted(scrub(err)) });
    return { reason: "forge-unreadable" };
  }
}

/** Who should hold a node-broker token, and for what, by principal. */
function wantedByPrincipal(grants: AccessGrants, repos: { name: string; closed: boolean }[], now: Date): Map<string, Wanted> {
  const out = new Map<string, Wanted>();
  for (const p of grants.principals) {
    const account = p.accounts.forge?.trim();
    if (p.status !== "active" || !account) continue;
    const { read, propose } = expandForgeAccess(p, repos, "forge", now);
    const repositories = [...new Set([...read, ...propose])].toSorted();
    if (repositories.length === 0) continue;
    // One token per agent, so a proposer's write scope also reaches the repos it may only read. That
    // is deliberate (ruling): the token lives only in the governed node broker's per-agent slot,
    // where every request is decided by the agent's own grants per repository and verb; the agent
    // never holds the token, so the token's scope is never the agent's reach.
    out.set(p.principal, { account, repositories, preset: propose.length > 0 ? "pull-requests" : "read" });
  }
  return out;
}

/** One sweep's pre-pass. Never throws for a grant; each failure is reported and the pass goes on. */
export async function reconcilePrincipalGrants(deps: Deps, src: PrincipalGrantSource): Promise<PrincipalGrantsReport> {
  const report: PrincipalGrantsReport = { outcome: "applied", created: [], rotated: [], revoked: [], unknownNodes: [], held: [], errors: [] };
  const failures = deps.principalFailures ?? defaultFailures;
  const skip = (reason: NonNullable<PrincipalGrantsReport["reason"]>) => ({ ...report, outcome: "skipped" as const, reason });
  const read = await readSources(src);
  if ("reason" in read) return skip(read.reason);

  const existing = await deps.db
    .select()
    .from(g)
    .where(
      and(
        eq(g.target, "node-broker"),
        eq(g.provider, PROVIDER),
        eq(g.instance, src.instance),
        ne(g.state, "revoked"),
        ...(deps.nodeId ? [eq(g.nodeId, deps.nodeId)] : []),
      ),
    );
  if (read.grants.principals.length === 0 && existing.length > 0) {
    log.warn("forge principal grants: the organization plane lists no agents while node-broker grants exist; nothing changes");
    return skip("no-principals");
  }

  const wanted = wantedByPrincipal(read.grants, read.repos, deps.now());
  // Where each wanted principal sits: its station's node (a principal occupies at most one station).
  const seats = wanted.size
    ? await deps.db
        .select({ principalId: stations.principalId, nodeId: stations.nodeId, tenantId: stations.tenantId })
        .from(stations)
        .where(inArray(stations.principalId, [...wanted.keys()]))
    : [];
  const seated = new Map<string, Seat>();
  const seatAt = (nodeId: string, tenantId: string, principal: string | null) => {
    const want = principal ? wanted.get(principal) : undefined;
    if (!principal || !want || (deps.nodeId && nodeId !== deps.nodeId)) return;
    seated.set(pairKey(nodeId, principal), { nodeId, tenantId, principal, ...want });
  };
  for (const s of seats) seatAt(s.nodeId, s.tenantId, s.principalId);
  if (wanted.size) for (const b of await remoteBenchSeats(deps)) seatAt(b.nodeId, b.tenantId, b.principal);

  // Ask each node holding a wanted principal about its broker, once.
  const statuses = new Map<string, NodeBrokerStatus>();
  for (const { nodeId } of seated.values()) {
    if (statuses.has(nodeId)) continue;
    const status: NodeBrokerStatus = deps.isNodeOnline(nodeId) ? await nodeBrokerStatus(deps, nodeId) : { kind: "unknown" };
    statuses.set(nodeId, status);
    if (status.kind === "unknown") report.unknownNodes.push(nodeId);
  }

  const covered = new Set<string>();
  for (const row of existing) {
    const key = pairKey(row.nodeId ?? "", row.principalId ?? "");
    covered.add(key);
    const want = seated.get(key);
    const status = want ? statuses.get(want.nodeId) : undefined;
    await guarded(report, row, async () => {
      if (row.state === "revoking") return;
      if (!want || status?.kind === "unregistered" || row.account !== want.account) {
        return revokeOne(deps, row, !want ? "not-wanted" : status?.kind === "unregistered" ? "node-broker-unregistered" : "account-changed", report);
      }
      if (status?.kind !== "registered") return;
      if (sameList(row.repositories, want.repositories) && row.preset === want.preset) {
        if (row.state === "verified") failures.delete(key);
        // Failed at an unchanged scope (after the node's ack, or a delivery it refused): nothing
        // would ever retry it, and the live index blocks a new one. Revoke it; the next sweep makes
        // a new one, unless this keeps happening (counted, then held).
        if (row.state === "failed") return revokeFailed(deps, row, want, status.publicKey, failures, report);
        return;
      }
      return rescope(deps, row, want, report);
    });
  }

  for (const [key, seat] of seated) {
    if (covered.has(key)) continue;
    const status = statuses.get(seat.nodeId);
    if (status?.kind !== "registered") continue;
    const held = failures.get(key);
    if (held && held.sig === failureSig(seat, status.publicKey) && held.count >= FAILURES_BEFORE_HOLD) {
      report.held.push({ principal: seat.principal, nodeId: seat.nodeId, failures: held.count });
      continue;
    }
    try {
      const row = await createNodeBrokerGrant(deps, src, seat, status.publicKey);
      report.created.push(row.id);
    } catch (err) {
      const code = err instanceof ForgeApiGrantError ? err.code : "error";
      const grantId = err instanceof ForgeApiGrantError ? (err.grantId ?? "") : "";
      report.errors.push({ grantId, principal: seat.principal, nodeId: seat.nodeId, error: `${code}: ${untrusted(scrub(err))}` });
    }
  }
  return report;
}

/** A remote bench stage's profile, as far as a seat needs it: its pinned occupant and occupancy epoch. */
const OccupiedProfile = z.object({ occupantPrincipalId: z.string().regex(/^prn_[0-9a-f]{20}$/), occupancyEpoch: z.number().int() });

/**
 * The bench host seats: each remote bench stage's occupant on its bench node, while the stage's
 * station is still occupied as its profile pins it (same principal, same occupancy epoch, as the
 * checkpoint claim checks). A re-staffed or deleted station seats no one there until the stage is
 * refreshed, so the old agent's bench grant is revoked on the next sweep. A stage row whose profile
 * does not parse seats no one (the bench stage store skips it too).
 */
async function remoteBenchSeats(deps: Deps): Promise<{ nodeId: string; tenantId: string; principal: string }[]> {
  const rows = await deps.db
    .select({ tenantId: benchStages.tenantId, nodeId: benchStages.benchNodeId, profile: benchStages.profile,
      occupant: stations.principalId, epoch: stations.occupancyEpoch })
    .from(benchStages)
    .innerJoin(stations, and(eq(stations.tenantId, benchStages.tenantId), eq(stations.id, benchStages.stationId)))
    .where(eq(benchStages.execution, "remote"));
  const out: { nodeId: string; tenantId: string; principal: string }[] = [];
  for (const row of rows) {
    let parsed: z.infer<typeof OccupiedProfile> | undefined;
    try {
      parsed = OccupiedProfile.parse(JSON.parse(row.profile));
    } catch {
      continue;
    }
    if (!row.nodeId || row.occupant !== parsed.occupantPrincipalId || row.epoch !== parsed.occupancyEpoch) continue;
    out.push({ nodeId: row.nodeId, tenantId: row.tenantId, principal: parsed.occupantPrincipalId });
  }
  return out;
}

async function guarded(report: PrincipalGrantsReport, row: Grant, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    const code = err instanceof ForgeApiGrantError ? err.code : "error";
    report.errors.push({ grantId: row.id, principal: row.principalId ?? "", nodeId: row.nodeId ?? "", error: `${code}: ${untrusted(scrub(err))}` });
  }
}

/**
 * A changed repo set or preset. A settled grant rotates with the new scope (the old token is revoked
 * only once the new one verifies); one mid-rotation is left to finish; any other live state (never
 * delivered, failed) is revoked, and the next sweep creates it afresh at the new scope.
 */
async function rescope(deps: Deps, row: Grant, want: Wanted, report: PrincipalGrantsReport): Promise<void> {
  if (rotationOf(row).rotating) return;
  const settled = (row.state === "delivered" || row.state === "verified") && !!row.tokenHandle && !row.sealedBlob;
  if (!settled || row.tokenHandle?.previous || row.tokenHandle?.orphan) {
    return revokeOne(deps, row, "rescoped-unsettled", report);
  }
  // A narrowing rotation that does not finish would leave the wider token live (an undo restores
  // it). Then the grant is revoked, the old token with it, and the next sweep makes it anew, narrower.
  const narrowing = narrows(deps, row, want);
  const audit = await auditFor(deps, row, "forge.api.rotate", `rotate:${want.preset}`);
  let failure: string | null = null;
  try {
    const out = await rotateGrant(deps, { tenantId: row.tenantId, grantId: row.id }, { scope: { repositories: want.repositories, preset: want.preset } });
    const done = out.state === "verified" && !out.tokenHandle?.previous && sameList(out.repositories, want.repositories) && out.preset === want.preset;
    report.rotated.push(row.id);
    await audit.done(done ? "ok" : "error", done ? undefined : untrusted(out.stateReason ?? out.state));
    if (!done) failure = untrusted(out.stateReason ?? out.state);
  } catch (err) {
    const code = err instanceof ForgeApiGrantError ? err.code : "error";
    failure = `${code}: ${untrusted(scrub(err))}`;
    await audit.done("error", failure);
    if (!narrowing) throw err;
  }
  if (!failure || !narrowing) return;
  report.errors.push({ grantId: row.id, principal: row.principalId ?? "", nodeId: row.nodeId ?? "", error: failure });
  return revokeOne(deps, row, "narrowing-rotation-failed", report);
}

/** Revoke a grant that failed at its wanted scope, and count it; at the threshold, say so once. */
async function revokeFailed(
  deps: Deps,
  row: Grant,
  want: Wanted,
  publicKey: string,
  failures: PrincipalFailureTracker,
  report: PrincipalGrantsReport,
): Promise<void> {
  const key = pairKey(row.nodeId ?? "", row.principalId ?? "");
  const sig = failureSig(want, publicKey);
  const prev = failures.get(key);
  const count = prev?.sig === sig ? prev.count + 1 : 1;
  failures.set(key, { sig, count });
  await revokeOne(deps, row, "failed", report);
  if (count !== FAILURES_BEFORE_HOLD) return;
  log.warn("forge node-broker grant keeps failing; held revoked until its scope or the node broker changes", {
    grantId: row.id,
    nodeId: row.nodeId,
    failures: count,
  });
  const audit = await auditFor(deps, row, "forge.api.reconcile.failing", "node-broker:held");
  await audit.done("error", untrusted(row.stateReason ?? "failed"));
}

/** Does `next` reach less than `prev`: a repository dropped, or a preset whose scopes are not a superset? */
function narrows(deps: Deps, prev: Grant, next: Wanted): boolean {
  if (!prev.repositories.every((r) => next.repositories.includes(r))) return true;
  const provider = deps.providers(prev.provider);
  const had = provider.scopesFor(prev.preset);
  const will = new Set(provider.scopesFor(next.preset));
  return !had.every((x) => will.has(x));
}

async function revokeOne(deps: Deps, row: Grant, cause: string, report: PrincipalGrantsReport): Promise<void> {
  const audit = await auditFor(deps, row, "forge.api.revoking", `revoking:${cause}`);
  try {
    const out = await revokeGrant(deps, { tenantId: row.tenantId, grantId: row.id });
    report.revoked.push(row.id);
    await audit.done("ok", out.outcome === "revoked" ? undefined : out.outcome);
  } catch (err) {
    await audit.done("error", untrusted(scrub(err)));
    throw err;
  }
}

function auditFor(deps: Deps, row: Grant, verb: string, action: string) {
  return recordAudit(deps.db, {
    tenantId: row.tenantId,
    userId: AUDIT_ACTOR,
    nodeId: row.nodeId ?? "",
    stationKey: row.stationIdSnapshot,
    verb,
    params: { key: row.id, kind: row.provider, action },
  });
}

/**
 * A new node-broker grant: the forge account ensured, the row inserted (or the live one found, under
 * the generation lock), audited, then minted → sealed to the node broker's key → delivered with its
 * principal (`advance`), then verified once.
 */
export async function createNodeBrokerGrant(
  deps: Deps,
  src: PrincipalGrantSource,
  input: Seat,
  publicKey: string,
): Promise<Grant> {
  await src.ensureAccount(input.account);
  const snapshot = nodeBrokerSnapshot(input.nodeId, input.principal);
  const now = deps.now();
  const row = await deps.db.transaction(async (tx) => {
    const findLive = async () =>
      (
        await tx
          .select()
          .from(g)
          .where(
            and(
              eq(g.target, "node-broker"),
              eq(g.nodeId, input.nodeId),
              eq(g.principalId, input.principal),
              eq(g.provider, PROVIDER),
              eq(g.instance, src.instance),
              ne(g.state, "revoked"),
            ),
          )
      )[0];
    const generation = await nextGeneration(tx, input.tenantId, snapshot, PROVIDER, src.instance);
    const live = await findLive();
    if (live) throw new ForgeApiGrantError("grant-exists", `node ${input.nodeId} already has a forge grant for this principal (${live.id}).`, live.id);
    const [inserted] = await tx
      .insert(g)
      .values({
        id: `fag_${crypto.randomUUID().replace(/-/g, "")}`,
        tenantId: input.tenantId,
        stationId: null,
        stationIdSnapshot: snapshot,
        target: "node-broker",
        nodeId: input.nodeId,
        provider: PROVIDER,
        instance: src.instance,
        mode: "minted",
        principalId: input.principal,
        account: input.account,
        expectedLogin: input.account,
        repositories: input.repositories,
        preset: input.preset,
        rules: [],
        allowGraphql: false,
        state: "authorised",
        generation,
        sameUserAckAt: now,
        sameUserAckBy: NODE_FENCE_ACK,
        createdBy: AUDIT_ACTOR,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!inserted) throw new ForgeApiGrantError("state-conflict", `node ${input.nodeId}: the forge grant row was not written.`);
    return inserted;
  });

  const audit = await recordAudit(deps.db, {
    tenantId: row.tenantId,
    userId: AUDIT_ACTOR,
    nodeId: input.nodeId,
    stationKey: snapshot,
    verb: "forge.api.grant",
    params: { stationKey: snapshot, key: row.id, kind: row.provider, action: `${row.mode}:${row.preset}` },
  });
  const target: DeliveryTarget = { id: snapshot, nodeId: input.nodeId, stationKey: snapshot, nodeBroker: { principal: input.principal } };
  try {
    let out = await advance(deps, row, target, deps.providers(PROVIDER), publicKey);
    if (out.state === "delivered") out = (await verifyGrant(deps, { tenantId: row.tenantId, grantId: row.id })).grant;
    await audit.done(out.state === "delivered" || out.state === "verified" ? "ok" : "error", out.stateReason ? untrusted(out.stateReason) : undefined);
    log.info("forge node-broker grant created", { grantId: row.id, nodeId: input.nodeId, state: out.state });
    return out;
  } catch (err) {
    await audit.done("error", untrusted(scrub(err)));
    throw err;
  }
}
