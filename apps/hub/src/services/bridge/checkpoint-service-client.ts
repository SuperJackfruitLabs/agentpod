/** Proposed Hub-only service transport. No spa_ agent token or worker context enters this client. */
import { createOrgPlaneClient } from "../../auth/org-plane/client";
import { orgPlane, type OrgPlaneConfig } from "../../auth/org-plane/config";
import { sharedPlaneVerifier } from "../../auth/org-plane/verify";
import { parsePendingCheckpointClaim, type PendingCheckpointClaim } from "./checkpoint-claim";
import { canonicalCheckpoint, checkpointDigest, parseCheckpointJSON } from "./checkpoint-json";
import { CheckpointRefused, claimedRepositories, parseCheckpointProfile, type CheckpointProfile } from "./checkpoint-profile";
import { parseCheckpointSource, parseSourceReceipt, parseSourceSnapshot, requireSourceBinding,
  type CheckpointSource, type CheckpointSourceReceipt, type CheckpointSourceSnapshot } from "./checkpoint-source";

import { checkpointSettlementSchema, checkedCheckpointReceipt, type CheckpointReceipt } from "./checkpoint-settlement-data";
import { noteCheckpoint, redact } from "./checkpoint-log";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
interface Options { plane?: OrgPlaneConfig; fetch?: Fetch }
export interface CheckpointServiceClient {
  /** GET permits an ended historical snapshot; callers must separately require active ownership before new effects. */
  settle(claim: PendingCheckpointClaim, retainedBody: string): Promise<CheckpointReceipt>;
  receipt(claim: PendingCheckpointClaim, retainedBody: string): Promise<CheckpointReceipt | undefined>;
  source(claim: PendingCheckpointClaim): Promise<CheckpointSourceSnapshot>;
  /** Verified issuer expiry only; the bearer itself remains private to the client. */
  sourceEvidence(claim: PendingCheckpointClaim): Promise<{ snapshot: CheckpointSourceSnapshot; reporterExpiresAtMs: number }>;
  /** Caller durably retains this exact source before admission; uncertainty never authorizes another execution. */
  admit(claim: PendingCheckpointClaim, source: CheckpointSource): Promise<CheckpointSourceReceipt>;
}

async function boundedBody(response: Response): Promise<Uint8Array> {
  const length = response.headers.get("content-length");
  if (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > 65_536)) throw new CheckpointRefused("source", "service.body.length");
  const reader = response.body?.getReader();
  if (!reader) throw new CheckpointRefused("source", "service.body.reader");
  const parts: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 65_536) throw new CheckpointRefused("source", "service.body.size");
      parts.push(next.value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); } // silent-catch-ok: releasing a reader already read or failed
  const out = new Uint8Array(size); let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.byteLength; }
  return out;
}

/** What SuperPipeline answered when it refused: its status and its redacted, bounded body. */
export class CheckpointServiceStatusError extends Error {
  constructor(readonly status: number, body: string) {
    super(`SuperPipeline answered ${status}: ${body}`);
    this.name = "CheckpointServiceStatusError";
  }
}

/**
 * The settlement refusals SuperPipeline gives the same body on every retry, each with the status it
 * answers it with (its `api-errors.ts`): the stage's own rules (`COMPLETION_REQUIRED`,
 * `APPROVAL_SUBJECT_REQUIRED`, `INVALID_OUTCOME`, `INVALID_COMPLETION_STATE`) and a body its settlement
 * contract refuses (`INVALID_CHECKPOINT`). The settlement is immutable once retained, so posting it
 * again can only be refused again. Every other answer (a timeout, a 5xx, `STALE_LEASE`,
 * `CHECKPOINT_CONFLICT`, a disabled or misconfigured service) may change, and keeps today's retry.
 */
export const FINAL_SETTLEMENT_REFUSALS: Readonly<Record<string, number>> = {
  COMPLETION_REQUIRED: 409, APPROVAL_SUBJECT_REQUIRED: 409, INVALID_OUTCOME: 400, INVALID_CHECKPOINT: 400,
  INVALID_COMPLETION_STATE: 500,
};

/** The board refused this settlement for good: its code, and its message, redacted. */
export class CheckpointSettlementRefusedError extends Error {
  constructor(readonly status: number, readonly boardCode: string, readonly boardMessage: string) {
    super(`SuperPipeline refused the settlement (${status} ${boardCode}): ${boardMessage}`);
    this.name = "CheckpointSettlementRefusedError";
  }
}

/** The board's `{ error: { code, message } }`, when the body is one. */
function boardError(text: string): { code: string; message: string } | undefined {
  try {
    const value: unknown = JSON.parse(text);
    const error: unknown = typeof value === "object" && value !== null ? Reflect.get(value, "error") : undefined;
    const code: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
    const message: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "message") : undefined;
    return typeof code === "string" ? { code, message: typeof message === "string" ? message : "" } : undefined;
  } catch { return undefined; } // silent-catch-ok: a body that is not the board's error envelope names no refusal
}

/**
 * A refused answer, named. A settlement POST that came back 500 used to park as a bare
 * `uncertain`: no status, no body. The body is the board's own error text, so it is read
 * bounded, redacted and logged. It decides one thing only: a settlement the board refused for good
 * (`FINAL_SETTLEMENT_REFUSALS`, at that code's own status) is `service.refused:<code>`, which fails
 * the run with the board's code and message instead of posting the same body forever.
 */
async function statusRefusal(code: "authority" | "unavailable" | "uncertain", response: Response, kind: string): Promise<CheckpointRefused> {
  let raw: string | undefined;
  try { raw = new TextDecoder().decode(await boundedBody(response)); }
  catch (error) { noteCheckpoint("service", "service.status.body", { kind, status: response.status }, error); }
  const body = raw === undefined ? "(body unreadable)" : redact(raw);
  const board = kind === "settlement" && raw !== undefined ? boardError(raw) : undefined;
  if (board && Object.hasOwn(FINAL_SETTLEMENT_REFUSALS, board.code) && FINAL_SETTLEMENT_REFUSALS[board.code] === response.status) {
    const cause = new CheckpointSettlementRefusedError(response.status, board.code, redact(board.message));
    noteCheckpoint("service", "service.refused", { kind, status: response.status, code: board.code }, cause);
    return new CheckpointRefused("invalid", `service.refused:${board.code}`, cause);
  }
  const cause = new CheckpointServiceStatusError(response.status, body);
  noteCheckpoint("service", "service.status", { kind, status: response.status }, cause);
  return new CheckpointRefused(code, `service.status:${response.status}`, cause);
}

/** Explicit construction only; the proposed installation flag is off by default.
 * The immutable profile is server-owned. Actual current station/tenant/control-pair checks remain mandatory at the port.
 */
export function createCheckpointServiceClient(configuration: CheckpointProfile, options: Options = {}): CheckpointServiceClient {
  const profile = parseCheckpointProfile(configuration);
  const plane = options.plane ?? orgPlane();
  const doFetch = options.fetch ?? fetch;
  const issuer = createOrgPlaneClient({ url: plane.url, credential: plane.serviceCredential,
    fetch: doFetch, timeoutMs: 5_000 });
  const verifier = sharedPlaneVerifier({ issuer: plane.issuer, audience: profile.sourceAudience,
    jwksUrl: plane.jwksUrl, product: "superpipeline", fetch: doFetch });

  async function exchange(claim: PendingCheckpointClaim, scope: "checkpoints:read" | "checkpoints:submit", body?: string, kind: "source" | "settlement" | "receipt" = "source"): Promise<{ raw: Uint8Array; expiresAtMs: number; missing: boolean }> {
    // No automatic retry, redirect, ambient cookie, private error body, or token exposure.
    let token: string;
    try { token = (await issuer.serviceToken(profile.sourceAudience)).accessToken; }
    catch (error) {
      noteCheckpoint("service", "service.token", { audience: profile.sourceAudience }, error);
      throw new CheckpointRefused("authority", "service.grant", error);
    }
    const claims = await verifier.verify(token);
    if (!claims || claims.principalKind !== "service" || claims.sub !== profile.reporterPrincipalId ||
      claims.org !== profile.organizationId || !claims.ent.includes("superpipeline") || claims.act !== undefined ||
      !(claims.scope?.split(/\s+/).includes(scope)) || claims.exp * 1000 <= Date.now()) throw new CheckpointRefused("authority", "service.grant");
    if (claim.policy.reporterPrincipalId !== claims.sub || claim.tenantId !== profile.sourceTenantId ||
      claim.boardId !== profile.target.board_id) throw new CheckpointRefused("authority", "service.claim");
    if (body !== undefined && Buffer.byteLength(body, "utf8") > 65_536) throw new CheckpointRefused("invalid", "service.request.size");
    const suffix = kind === "source" ? "checkpoint-source" : kind === "settlement" ? "checkpoint-settlements" : "checkpoint";
    const path = `/v1/boards/${encodeURIComponent(claim.boardId)}/runs/${encodeURIComponent(claim.runId)}/${suffix}`;
    let missing = false;
    const signal = AbortSignal.timeout(5_000);
    let timerListener: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      timerListener = () => reject(new CheckpointRefused(body === undefined ? "unavailable" : "uncertain", "service.timeout"));
      signal.addEventListener("abort", timerListener, { once: true });
    });
    try {
      const raw = await Promise.race([aborted, (async () => {
        const response = await doFetch(profile.sourceOrigin + path, { method: body === undefined ? "GET" : "POST",
          redirect: "error", credentials: "omit", signal, headers: {
            authorization: `Bearer ${token}`, accept: "application/json", "accept-encoding": "identity",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          }, ...(body === undefined ? {} : { body }) });
        if (response.status === 401 || response.status === 403) throw await statusRefusal("authority", response, kind);
        if (kind === "receipt" && response.status === 404) {
          const missingBody = await boundedBody(response);
          if (canonicalCheckpoint(parseCheckpointJSON(missingBody)) !== canonicalCheckpoint({ error: { code: "CHECKPOINT_RECEIPT_MISSING" } }))
            throw new CheckpointRefused("unavailable", "service.receipt_missing");
          missing = true;
          return missingBody;
        }
        if (response.status !== 200) throw await statusRefusal(body === undefined ? "unavailable" : "uncertain", response, kind);
        if (response.headers.get("content-encoding") && response.headers.get("content-encoding") !== "identity")
          throw new CheckpointRefused(body === undefined ? "unavailable" : "uncertain", "service.encoding");
        return boundedBody(response);
      })()]);
      // A service JWT expiring during the await cannot support a fresh observation.
      if (claims.exp * 1000 <= Date.now()) throw new CheckpointRefused("authority", "service.grant.expired");
      return { raw, expiresAtMs: claims.exp * 1000, missing };
    } catch (error) {
      if (error instanceof CheckpointRefused) throw error;
      noteCheckpoint("service", body === undefined ? "service.read" : "service.write", { kind }, error);
      throw new CheckpointRefused(body === undefined ? "unavailable" : "uncertain", "service.error", error);
    } finally { if (timerListener) signal.removeEventListener("abort", timerListener); }
  }
  function retainedBody(value: PendingCheckpointClaim, body: string): PendingCheckpointClaim {
    const claim = parsePendingCheckpointClaim(value);
    let pins: ReturnType<typeof claimedRepositories>;
    try { pins = claimedRepositories(profile, claim); }
    catch (error) { throw new CheckpointRefused("source", "service.retained_body", error); }
    const submitted = checkpointSettlementSchema.parse(parseCheckpointJSON(new TextEncoder().encode(body)));
    const report = submitted.checkpoint;
    const binding = report.binding;
    if (canonicalCheckpoint(submitted) !== body || binding.boardId !== claim.boardId || binding.cardId !== claim.cardId ||
      binding.runId !== claim.runId || binding.stageKey !== claim.stageKey || binding.leaseEpoch !== claim.leaseEpoch ||
      binding.agentId !== claim.agentId || binding.nodeId !== profile.target.node_id || binding.stationId !== profile.target.station_id ||
      report.policyDigest !== claim.policyDigest || report.checkpoint.checkpointRepository !== claim.policy.checkpointRepository ||
      report.checkpoint.members.length !== pins.length || report.checkpoint.members.some((m, index) => {
        const pin = pins[index];
        return !pin || pin.name !== m.name || pin.provider !== m.provider || pin.repository !== m.repository || pin.objectFormat !== m.objectFormat ||
          m.branch !== "card/" + claim.cardId;
      })) throw new CheckpointRefused("source", "service.retained_body");
    return claim;
  }
  return {
    settle: async (value, body) => {
      const claim = retainedBody(value, body);
      const reply = await exchange(claim, "checkpoints:submit", body, "settlement");
      return checkedCheckpointReceipt(reply.raw, body, profile.reporterPrincipalId);
    },
    receipt: async (value, body) => {
      const claim = retainedBody(value, body);
      const reply = await exchange(claim, "checkpoints:read", undefined, "receipt");
      return reply.missing ? undefined : checkedCheckpointReceipt(reply.raw, body, profile.reporterPrincipalId);
    },
    source: async (value) => {
      const claim = parsePendingCheckpointClaim(value);
      return parseSourceSnapshot((await exchange(claim, "checkpoints:read")).raw, profile, claim);
    },
    sourceEvidence: async (value) => {
      const claim = parsePendingCheckpointClaim(value);
      const response = await exchange(claim, "checkpoints:read");
      return { snapshot: parseSourceSnapshot(response.raw, profile, claim), reporterExpiresAtMs: response.expiresAtMs };
    },
    admit: async (value, input) => {
      const claim = parsePendingCheckpointClaim(value);
      const source = parseCheckpointSource(input);
      requireSourceBinding(profile, claim, source);
      const body = canonicalCheckpoint(source);
      const receipt = parseSourceReceipt((await exchange(claim, "checkpoints:submit", body)).raw);
      if (receipt.runId !== claim.runId || receipt.leaseEpoch !== claim.leaseEpoch ||
        receipt.sourceDigest !== await checkpointDigest(source)) throw new CheckpointRefused("source", "source.admission");
      return receipt;
    },
  };
}
