/**
 * A remote bench stage's attempt, after its source is admitted (spec §4-§5, operator decisions 1, 2, 4):
 *
 * - `attach_pending`: the agent's node hands over the station's bench public key
 *   (`bench.identity.ensure`); the bench host's node asks SuperBench for a writer certificate for it
 *   (`attach`); the agent's node points the station's terminal at the bench (`bench.remote.attach`).
 * - `working`: one ACP turn on the station, in a session opened after the attach, whose cwd is the
 *   bench's workspace root. Each pass renews the certificate once less than ten minutes remain, and
 *   heartbeats the run at most once a minute, only while the agent is alive and its node still
 *   holds this attempt's attachment. The end of the agent's turn is "done".
 *   The turn is bounded by the stage's task timeout, from the first turn's start across dirty retries
 *   and hub restarts; past it the session is ended and nothing more is heartbeated or renewed, so the
 *   board reclaims the run. A turn that ends any other way than the agent ending it, or whose
 *   agent's node stops holding the attachment, is not heartbeated either: the hub never fails or
 *   releases the run itself. After a hub restart there is no turn: the agent is told to continue in
 *   a fresh session once (`resumed`), and only while its station is online and the bound has time left.
 * - `finish_pending`: the bench host's node checkpoints, stops and releases (`finish`). A tree with
 *   uncommitted or untracked files is refused `dirty`, after the node fenced every session: the agent
 *   is attached again (a new certificate), given a fresh session and told, twice at most. Past that,
 *   a bench host's node that can (`bench.remote.discard`) is asked to `discard`: SuperBench returns
 *   the workspace to its last confirmed checkpoint and keeps what it removed, and the finish is sent
 *   again, its report naming what was discarded (the settlement's `discarded`, or the failure's
 *   reason). A node without the capability, or a SuperBench without the operation (`unsupported`),
 *   fails the run as before, the lease held for an operator; each other refusal fails it with its own
 *   reason. A completion goes to `completed` exactly as a one-shot run's does; the station is
 *   detached, and the settlement is today's.
 * - A checks-only stage (`task.checks_only`) works the same way in its own copy of the card's bench
 *   (the node recovers it from the bench's checkpoint and lets it go when the turn ends); a commit in
 *   the copy is refused `committed` at the finish, and the card's bench settles unchanged.
 *
 * A run the board ended (reclaimed, blocked or failed through the board tools, moved) is the
 * orchestrator's `endEndedRun`: the bench host's node is told, stops and releases, and
 * `endRemoteWork` ends the agent's session and detaches its station.
 *
 * The Hub never holds a lease token or a private key, and keeps no certificate: only the key's
 * fingerprint and where the bench is (checkpoint-remote-state.ts). From its claim until its station
 * is confirmed detached, a remote attempt's station takes no other board work (`stationBenchBusy`);
 * a detach that failed is asked again by the sweep (checkpoint-remote-sweep.ts).
 */
import { createHash } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { BENCH_COORDINATOR_MAX_HANDOFF, BenchCoordinatorRequest, type BenchCoordinatorDiscard, type BenchCoordinatorResponse } from "@agentpod/contract";
import { z } from "zod";
import { db } from "../../db/drizzle";
import { checkpointDispatches } from "../../db/schema/checkpoint-dispatch";
import { stations } from "../../db/schema/stations";
import { nodes } from "../../db/schema/nodes";
import { canonicalCheckpoint, parseCheckpointJSON } from "./checkpoint-json";
import { closeStationSessions } from "../acp";
import { CHECKPOINT_REMOTE_PHASES, CHECKPOINT_TERMINAL_PHASES, recordCheckpointRemoteDetached, updateCheckpointRemote, type advanceCheckpointAttempt, type failCheckpointAttempt,
  type RetainedCheckpointAttempt } from "./checkpoint-ledger";
import { CheckpointRefused, isRemoteProfile, parseCheckpointProfile, type CheckpointProfile } from "./checkpoint-profile";
import { retainedCheckpointSource } from "./checkpoint-current-decision";
import { buildCheckpointSettlement } from "./checkpoint-report";
import { benchMessage, classifySettlementRefusal } from "./checkpoint-refusal";
import { noteCheckpoint, redact } from "./checkpoint-log";
import { agentAttachedTo, attachAgent, benchCall, detachAgent, ensureIdentity, type RemoteCallDeps } from "./checkpoint-remote-calls";
import { canonicalRemoteState, heldCopyKey, mayBeAttached, parseRemoteState, publicKeyFingerprint, type RemoteState } from "./checkpoint-remote-state";
import { checkpointActivity, postCheckpointActivity } from "./checkpoint-activity";
import { readRunEnded } from "./checkpoint-run-ended";
import { REMOTE_TURN_PREFACE, startRemoteTurn, type RemoteTurn, type RemoteTurnDeps, type RemoteTurnEnd } from "./checkpoint-remote-turn";
import type { DispatchResult } from "./dispatch-types";
import type { SuperpipelineClient } from "./superpipeline";

export type { RemoteState } from "./checkpoint-remote-state";
export const REMOTE_PHASES = CHECKPOINT_REMOTE_PHASES;
/** Renew the agent's certificate once less than this much of it is left (decision 6; certificates last 30 minutes). */
export const REMOTE_RENEW_BEFORE_MS = 600_000;
/** How many times the agent is told to commit a dirty tree before the run fails. */
export const REMOTE_DIRTY_RETRIES = 2;
/** The most often a working attempt heartbeats its run. */
export const REMOTE_HEARTBEAT_MS = 60_000;
/** How soon a working attempt is driven again: each pass renews, heartbeats and reads the turn. */
export const REMOTE_RECHECK_MS = 5_000;
/** Said to the agent when the bench refused its finish over a dirty tree, before SuperBench's own words. */
export const REMOTE_DIRTY_PROMPT = "The workspace has uncommitted or untracked files. Commit or remove them, then end your turn.";
/** The same, for a checks-only stage, which makes no commit. */
export const REMOTE_CHECK_DIRTY_PROMPT = "Your copy of the workspace has uncommitted or untracked files. Remove them (a checking stage makes no commit), then end your turn.";
/** Said before the card on a checks-only stage, in place of REMOTE_TURN_PREFACE. */
export const REMOTE_CHECK_PREFACE = "You are checking this card's work in your own copy of its workspace on a remote bench, through your terminal and " +
  "file tools; the copy's root is your working directory, and it holds the card's last checkpoint. Make no commit: this stage " +
  "checks the work and settles it unchanged, and a commit in the copy fails the stage. The copy is removed when your turn ends. " +
  "Record your outcome (pass, or changes-needed with your findings) with superpipeline_complete, then end your turn.";
/** Advertised by a bench host's node that serves `discard`. */
export const REMOTE_DISCARD_CAPABILITY = "bench.remote.discard";
/** The most of a discard's account the report and a failure carry. */
const DISCARD_WORDS_LIMIT = 2_000;
/** The most of the agent's summary the report carries, across its turns (the settlement takes 8192 per value). */
export const REMOTE_SUMMARY_LIMIT = 8_000;
/** Said to the agent in the fresh session a hub restart opens, after the preface. */
export const REMOTE_RESUME_PROMPT = "Your previous turn was interrupted; the workspace still holds your work. Continue.";
/** After a re-attach failed, how long before it is tried again (each try asks both nodes and opens a session). */
export const REMOTE_REATTACH_RETRY_MS = 60_000;
/** From the claim to the finish: a remote attempt in one of these phases holds its station. */
// failure_pending too: a failed remote attempt whose bench is not yet released (held for an operator) keeps its station.
const HOLDING_PHASES = ["prepare_pending", "prepared", "source_pending", "admitted", ...CHECKPOINT_REMOTE_PHASES, "failure_pending"];

/** The Hub's pieces a remote phase uses beyond the drive's: the station's ACP port, and seams for tests. */
export interface RemoteSeams {
  turn: RemoteTurnDeps;
  start?: typeof startRemoteTurn;
  update?: typeof updateCheckpointRemote;
  /** The station's key on its node (`stations.station_key`). */
  stationKey?: (tenantId: string, stationId: string) => Promise<string>;
}
export interface RemoteDriveDeps extends RemoteCallDeps {
  advance: typeof advanceCheckpointAttempt;
  fail: typeof failCheckpointAttempt;
  now(): number;
  remote?: RemoteSeams;
  /** The bench host's node's advertised capabilities (default: its `nodes` row). Test seam. */
  capabilities?: (tenantId: string, nodeId: string) => Promise<readonly string[] | undefined>;
}
/** One remote phase's pass: the attempt as it now stands, for the drive to go on with, or the pass's result. */
export type DriveStep = { attempt: RetainedCheckpointAttempt } | { result: DispatchResult };
type Executor = NonNullable<CheckpointProfile["executor"]>;

const encode = (raw: string) => new TextEncoder().encode(raw);
const hash = (raw: string) => createHash("sha256").update(raw, "utf8").digest("hex");

/**
 * The live turn of each working attempt in this process. A restart loses it (the attempt then parks).
 * `startedAt` is the first turn's start: dirty retries share the stage's one turn bound.
 */
interface Live { turn: RemoteTurn; lastBeat: number; startedAt: number; end?: RemoteTurnEnd }
const live = new Map<string, Live>();
/** When a re-attach that failed may be tried again, per attempt. */
const reattachAfter = new Map<string, number>();
const liveKey = (attempt: RetainedCheckpointAttempt) => `${attempt.row.tenantId}\0${attempt.row.attemptId}`;
function watch(entry: Live): void {
  const done = entry.turn.done;
  void (async () => {
    const end = await done;
    if (entry.turn.done === done) entry.end = end;
  })();
}
/** Test seam: forget every live turn. */
export function resetRemoteTurnsForTests(): void { live.clear(); reattachAfter.clear(); }
/** Test seam: resolves once the attempt's live turn has ended and the drive can see it, or after `withinMs`. */
export async function remoteTurnEndForTests(tenantId: string, attemptId: string, withinMs = 10_000): Promise<void> {
  const entry = live.get(`${tenantId}\0${attemptId}`);
  if (!entry) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([entry.turn.done, new Promise<void>((resolve) => { timer = setTimeout(resolve, withinMs); })]);
  clearTimeout(timer);
  for (let i = 0; i < 4; i++) await Promise.resolve();
}

/** Whether the attempt is a checks-only stage's: the task it was claimed with says so. */
export const checksOnly = (attempt: RetainedCheckpointAttempt) => attempt.request.task.checks_only === true;
/**
 * A checks-only attempt's copy branch, as the bench host's node names it (benchremote.CopyBranch): beside
 * the card's own branch under card/, the only branches a bench host's deploy key may push.
 */
export const copyBranch = (attempt: RetainedCheckpointAttempt) =>
  `card/${attempt.claim.cardId}-check-${createHash("sha256").update(attempt.row.attemptId, "utf8").digest("hex").slice(0, 12)}`;
const preface = (attempt: RetainedCheckpointAttempt) => checksOnly(attempt) ? REMOTE_CHECK_PREFACE : REMOTE_TURN_PREFACE;

const meta = (attempt: RetainedCheckpointAttempt) => ({ tenantId: attempt.row.tenantId, boardId: attempt.row.boardId,
  runId: attempt.claim.runId, attemptId: attempt.row.attemptId, phase: attempt.row.phase });
const running = (attempt: RetainedCheckpointAttempt): DispatchResult => ({ status: "unreported", externalRunId: attempt.claim.runId,
  attemptId: attempt.row.attemptId, reason: "Checkpoint dispatch requires reconciliation", recheckMs: REMOTE_RECHECK_MS });
const said = (message: string) => { const text = redact(message).replace(/\s+/g, " ").trim().slice(0, 200); return text ? `: "${text}"` : ""; };
/**
 * The stage's own task timeout (`fleet bench stage --task-timeout`, 30 minutes unless set) bounds the
 * agent's work, retries included: the value the attempt's request retained when the card was claimed.
 */
const turnBoundMs = (attempt: RetainedCheckpointAttempt) => attempt.request.task.timeout_seconds * 1000;
/** When the agent's first turn started, as retained. A state without it counts from the claim. */
function turnStart(attempt: RetainedCheckpointAttempt, state: RemoteState): number {
  const at = state.turnStartedAt ? Date.parse(state.turnStartedAt) : NaN;
  return Number.isFinite(at) ? at : attempt.row.createdAt.getTime();
}
/** No session is opened once the stage's bound is spent: the attempt parks unheartbeated, and the board reclaims the run. */
function requireTurnTime(attempt: RetainedCheckpointAttempt, startedAt: number, deps: RemoteDriveDeps): void {
  if (deps.now() - startedAt >= turnBoundMs(attempt)) throw new CheckpointRefused("uncertain", "remote.turn.timeout");
}

function requireState(attempt: RetainedCheckpointAttempt): RemoteState {
  const state = parseRemoteState(attempt.row.remote);
  if (!state) throw new CheckpointRefused("source", "remote.state");
  return state;
}
function without(state: RemoteState, field: "finishRequest" | "retryPrompt" | "verdict"): RemoteState {
  const { [field]: dropped, ...rest } = state;
  return dropped === undefined ? state : rest;
}
/** The agent's summary in a retained finish request, if it gave one. */
function summaryOf(retained: string | undefined): string | undefined {
  if (!retained) return undefined;
  const sent = BenchCoordinatorRequest.parse(parseCheckpointJSON(encode(retained)));
  const summary = sent.operation === "finish" ? sent.report.handoff.summary : undefined;
  return summary ? summary.slice(0, REMOTE_SUMMARY_LIMIT) : undefined;
}
const joined = (earlier: string | undefined, later: unknown) => [earlier, typeof later === "string" ? later : undefined]
  .filter((part): part is string => !!part).join("\n\n").slice(0, REMOTE_SUMMARY_LIMIT);

/**
 * What the agent recorded on the board for this run with `superpipeline_complete`: SuperPipeline checks
 * it against the stage's completion rule when it is recorded and stores it on the run without settling
 * (`run.handoffDraft`, for this lease only). Undefined when nothing was recorded, which keeps the turn's
 * own handoff and a pass.
 */
const recordedHandoff = z.object({ leaseEpoch: z.number().int(), handoff: z.record(z.string(), z.string()),
  outcome: z.enum(["pass", "changes-needed"]), findings: z.string().min(1).max(8192).optional() }).passthrough()
  .refine((draft) => draft.outcome !== "changes-needed" || draft.findings !== undefined);
type RecordedHandoff = z.infer<typeof recordedHandoff>;
async function readRecordedHandoff(client: SuperpipelineClient, attempt: RetainedCheckpointAttempt): Promise<RecordedHandoff | undefined> {
  const context = await client.context(attempt.claim.runId, attempt.claim);
  const raw = context.run.handoffDraft;
  if (raw === undefined || raw === null) return undefined;
  const parsed = recordedHandoff.safeParse(raw);
  // Never read as nothing recorded: that would settle a pass the agent may not have given.
  if (!parsed.success) throw new CheckpointRefused("source", "remote.handoff.shape", parsed.error);
  return parsed.data.leaseEpoch === attempt.claim.leaseEpoch ? parsed.data : undefined;
}
/**
 * The most fields the agent's and the turn's handoff take: a settlement carries 64 (SuperPipeline's
 * checkpoint-settlement.v1), and two are kept for the hub's own `branch` and `discarded`.
 */
const HANDOFF_FIELDS = 62;
/** Fields the hub sets on a remote stage's handoff, never the agent: the card's branch, and what a discard removed. */
const HUB_FIELDS: ReadonlySet<string> = new Set(["branch", "discarded"]);
/**
 * The agent's recorded fields first (never a field the hub owns); the turn's own (summary, station,
 * session) where it named none and there is room.
 */
function withRecorded(turn: Record<string, unknown>, recorded: RecordedHandoff | undefined): Record<string, unknown> {
  if (!recorded) return turn;
  const out: Record<string, unknown> = Object.fromEntries(Object.entries(recorded.handoff)
    .filter(([field]) => !HUB_FIELDS.has(field)).slice(0, HANDOFF_FIELDS));
  for (const [field, value] of Object.entries(turn))
    if (!Object.hasOwn(out, field) && Object.keys(out).length < HANDOFF_FIELDS) out[field] = value;
  return out;
}

async function stationKeyOf(tenantId: string, stationId: string): Promise<string> {
  const [row] = await db.select({ key: stations.stationKey }).from(stations).where(and(eq(stations.tenantId, tenantId), eq(stations.id, stationId)));
  if (!row) throw new CheckpointRefused("authority", "facts.row");
  return row.key;
}

const attachRequest = (attempt: RetainedCheckpointAttempt, binding: string, publicKey: string) => JSON.stringify(
  BenchCoordinatorRequest.parse({ version: attempt.request.version, operation: "attach", tenant_id: attempt.request.identity.tenant_id,
    board_id: attempt.request.identity.board_id, station_id: attempt.request.identity.station_id, identity: attempt.request.identity,
    target: attempt.request.target, binding_sha256: binding, public_key: publicKey }));
/**
 * The report is an object of strings (the contract's handoff): any other value is sent as its JSON.
 * `branch` is the hub's, not the agent's: the branch the checkpoint pushes the card's commits to in
 * every repository, `card/<card id>` (the bench host's node names each member's branch so). The next
 * stage reads it in its handoff, so the agent that opens the pull request, on its own station, knows
 * the head branch without the bench host holding any forge credential.
 */
export const finishRequest = (attempt: RetainedCheckpointAttempt, binding: string, handoff: Record<string, unknown>,
  discarded?: BenchCoordinatorDiscard) => JSON.stringify(
  BenchCoordinatorRequest.parse({ version: attempt.request.version, operation: "finish", tenant_id: attempt.request.identity.tenant_id,
    board_id: attempt.request.identity.board_id, station_id: attempt.request.identity.station_id, identity: attempt.request.identity,
    target: attempt.request.target, binding_sha256: binding, report: { outcome: "complete", handoff: Object.fromEntries(
      Object.entries({ ...handoff, branch: cardBranch(attempt), ...(discarded ? { discarded: discardWords(discarded) } : {}) })
        .map(([field, value]) => [field, typeof value === "string" ? value : JSON.stringify(value) ?? ""])) } }));
/** The discard the hub asks of the bench host's node: no token, path or key, only the attempt and its binding. */
export const discardRequest = (attempt: RetainedCheckpointAttempt, binding: string) => JSON.stringify(
  BenchCoordinatorRequest.parse({ version: attempt.request.version, operation: "discard", tenant_id: attempt.request.identity.tenant_id,
    board_id: attempt.request.identity.board_id, station_id: attempt.request.identity.station_id, identity: attempt.request.identity,
    target: attempt.request.target, binding_sha256: binding }));
/**
 * What a discard removed and kept, in words for the settlement's `discarded` and a failure's reason: SuperBench's
 * retained id, and per member that had anything, its commits past the checkpoint and its paths (the first few).
 */
export function discardWords(d: BenchCoordinatorDiscard): string {
  const members = d.members.filter((m) => m.paths > 0 || m.committed).map((m) => {
    const paths = m.paths === 0 ? "" : `${m.paths} path${m.paths === 1 ? "" : "s"}` +
      (m.first_paths.length ? ` (${m.first_paths.join(", ")}${m.paths > m.first_paths.length ? ", …" : ""})` : "");
    return `${m.name}: ${[m.committed ? "commits after the checkpoint" : "", paths].filter(Boolean).join(" and ")}`;
  });
  const text = `SuperBench discard ${d.id} kept ${members.length ? members.join("; ") : "nothing that differed"}`;
  return redact(text).slice(0, DISCARD_WORDS_LIMIT);
}
/** The handoff a retained finish request carries, less the hub's own fields. */
function retainedHandoff(retained: string): Record<string, string> {
  const sent = BenchCoordinatorRequest.parse(parseCheckpointJSON(encode(retained)));
  if (sent.operation !== "finish") throw new CheckpointRefused("source", "remote.state");
  return Object.fromEntries(Object.entries(sent.report.handoff).filter(([field]) => !HUB_FIELDS.has(field)));
}
/** The branch a card's bench checkpoints to, in every repository of its workspace. */
export const cardBranch = (attempt: RetainedCheckpointAttempt) => "card/" + attempt.claim.cardId;

/** A bench host's node refusal that is about the moment (its current check, an internal error): parked, never failed. */
const BENCH_PARKED: ReadonlySet<string> = new Set(["stale_owner", "unavailable", "pending"]);
const why = (response: BenchCoordinatorResponse) => response.state === "refused" && "code" in response ? `refused.${response.code}` : response.state;
type Refusal = { code: string; reason: string; evidence: string };

/**
 * The agent's node's attach, under the station's session-open lock: no ordinary session on the
 * station opens while its terminal is being pointed at the bench (an open that waited re-checks busy).
 */
const underStationLock = <T>(seams: RemoteSeams, stationId: string, fn: () => Promise<T>): Promise<T> =>
  seams.turn.acp.withStationLock ? seams.turn.acp.withStationLock(stationId, fn) : fn();

/**
 * The certificate for the station's own key, asked of the bench host's node and installed by the
 * agent's. Parks on anything that is not a definite refusal; returns a definite one for the run to fail.
 * `retain` stores the attach request's digest before it is sent, because the node's current check names
 * it; `agentAttachSent` is stored before the agent's node is asked, so a lost reply still detaches.
 */
async function certify(attempt: RetainedCheckpointAttempt, deps: RemoteDriveDeps, seams: RemoteSeams, executor: Executor, step: string,
  retain: (state: Pick<RemoteState, "publicKeyFingerprint" | "attachRequestSHA256">) => Promise<RetainedCheckpointAttempt>):
  Promise<{ attempt: RetainedCheckpointAttempt; validBefore: string; credential: { user: string; address: string; workingDirectory: string } } |
    { attempt: RetainedCheckpointAttempt; refusal: Refusal }> {
  const station = { stationId: executor.stationId, stationKey: await (seams.stationKey ?? stationKeyOf)(attempt.row.tenantId, executor.stationId) };
  const key = await ensureIdentity(executor.nodeId, station, deps);
  if ("refused" in key) {
    if (key.refused.code === "unavailable") throw new CheckpointRefused("uncertain", `remote.${step}.identity.unavailable`);
    return { attempt, refusal: { code: key.refused.code, evidence: JSON.stringify(key.refused),
      reason: `Checkpoint failed: the agent's node has no bench identity for the station (${key.refused.code})${said(key.refused.message)}. Nothing ran.` } };
  }
  const { prepared } = await retainedCheckpointSource(attempt);
  const request = attachRequest(attempt, prepared.binding_sha256, key.ok);
  let current = await retain({ publicKeyFingerprint: publicKeyFingerprint(key.ok), attachRequestSHA256: hash(request) });
  const response = await benchCall(current, request, deps);
  if (response.state !== "attached") {
    if (response.state !== "refused" || !("code" in response) || BENCH_PARKED.has(response.code))
      throw new CheckpointRefused("uncertain", `remote.${step}:${why(response)}`);
    const message = "detail" in response && response.detail?.message ? said(response.detail.message) : "";
    return { attempt: current, refusal: { code: response.code, evidence: JSON.stringify(response),
      reason: `Checkpoint failed: the bench refused the agent's certificate (${response.code})${message}. Nothing was reported as a pass.` } };
  }
  const sending = requireState(current);
  if (!sending.agentAttachSent)
    current = await (seams.update ?? updateCheckpointRemote)(current, canonicalRemoteState({ ...sending, agentAttachSent: true }));
  const c = response.credential;
  const agent = await underStationLock(seams, executor.stationId,
    () => attachAgent(executor.nodeId, { ...station, attemptId: attempt.row.attemptId, credential: c }, deps));
  if ("refused" in agent) {
    if (agent.refused.code === "unavailable") throw new CheckpointRefused("uncertain", `remote.${step}.agent.unavailable`);
    return { attempt: current, refusal: { code: agent.refused.code, evidence: JSON.stringify(agent.refused),
      reason: `Checkpoint failed: the agent's node could not attach the station to the bench (${agent.refused.code})${said(agent.refused.message)}. Nothing was reported as a pass.` } };
  }
  return { attempt: current, validBefore: agent.ok.validBefore, credential: { user: c.user, address: c.address, workingDirectory: c.working_directory } };
}

/**
 * End the attempt's remote work in this process: the turn's session is ended and the station detached
 * whenever an attach may have applied, the state recording it. A detach that fails or is refused is
 * named, and the station stays busy (`stationBenchBusy`) until a later detach is confirmed.
 */
async function endRemote(attempt: RetainedCheckpointAttempt, deps: Pick<RemoteCallDeps, "request">, seams: Partial<RemoteSeams>,
  executor: Executor, reason: string): Promise<RetainedCheckpointAttempt> {
  const entry = live.get(liveKey(attempt));
  live.delete(liveKey(attempt));
  reattachAfter.delete(liveKey(attempt));
  if (entry) await entry.turn.cancel(reason);
  const state = parseRemoteState(attempt.row.remote);
  if (!state || !mayBeAttached(state)) return attempt;
  // No turn in this process (a hub restart, an operator's retirement): every session on the station is ended.
  if (!entry) {
    try { if (!await closeSessions(seams, attempt, executor, reason)) noteCheckpoint("remote", "remote.session.unclosed", meta(attempt)); }
    catch (error) { noteCheckpoint("remote", "remote.session.end", meta(attempt), error); }
  }
  try {
    const reply = await detachAgent(executor.nodeId, { stationId: executor.stationId, attemptId: attempt.row.attemptId }, deps);
    if ("refused" in reply) { noteCheckpoint("remote", `remote.detach.${reply.refused.code}`, meta(attempt)); return attempt; }
    return await (seams.update ?? writeRemote)(attempt, canonicalRemoteState({ ...state, detached: true }));
  } catch (error) {
    noteCheckpoint("remote", "remote.detach", meta(attempt), error);
    return attempt;
  }
}

/** The retained state written as the ledger allows in the attempt's phase: an ended attempt only records a detach. */
async function writeRemote(attempt: RetainedCheckpointAttempt, remote: string): Promise<RetainedCheckpointAttempt> {
  if (!CHECKPOINT_TERMINAL_PHASES.has(attempt.row.phase)) return updateCheckpointRemote(attempt, remote);
  if (!await recordCheckpointRemoteDetached(attempt, remote)) throw new CheckpointRefused("stale", "ledger.raced");
  return { ...attempt, row: { ...attempt.row, remote } };
}

/**
 * End every session on the station and confirm no agent process of theirs still runs: all of them
 * worked in the bench. False when that cannot be confirmed (checkpoint-remote's callers then open nothing).
 */
function closeSessions(seams: Partial<RemoteSeams>, attempt: RetainedCheckpointAttempt, executor: Executor, reason: string): Promise<boolean> {
  const input = { tenantId: attempt.row.tenantId, stationId: executor.stationId };
  // Outside a station's loop (an operator's retirement) the hub's own sessions are asked directly.
  if (!seams.turn) return closeStationSessions(input.tenantId, input.stationId, reason);
  return seams.turn.acp.closeStationSessions?.(input, reason) ?? Promise.resolve(false);
}

/**
 * Before a fresh session after a hub restart (a resume, or a dirty retry's re-attach): the sessions the
 * agent worked in are confirmed closed, or nothing opens and the attempt parks, unheartbeated.
 */
async function requireSessionsClosed(seams: RemoteSeams, attempt: RetainedCheckpointAttempt, executor: Executor): Promise<void> {
  if (!await closeSessions(seams, attempt, executor, "The hub restarted; the agent continues in a fresh session."))
    throw new CheckpointRefused("uncertain", "remote.session.unclosed");
}

/**
 * End a remote attempt's work from outside its phases (a run the board ended, a superseded profile):
 * the agent's session is ended and its station detached when an attach may have applied. Never
 * throws for a detach: one that fails is named and left to the sweep. A one-shot attempt is unchanged.
 */
export async function endRemoteWork(attempt: RetainedCheckpointAttempt, deps: Pick<RemoteCallDeps, "request"> & { remote?: RemoteSeams },
  reason: string): Promise<RetainedCheckpointAttempt> {
  const executor = attempt.profile.executor;
  if (!isRemoteProfile(attempt.profile) || !executor) return attempt;
  return endRemote(attempt, deps, deps.remote ?? {}, executor, reason);
}

async function failRemote(attempt: RetainedCheckpointAttempt, refusal: Refusal, deps: RemoteDriveDeps, seams: RemoteSeams,
  executor: Executor): Promise<DriveStep> {
  const ended = await endRemote(attempt, deps, seams, executor, "The remote bench stage failed.");
  return { attempt: (await deps.fail(ended, { ...refusal, disposition: "failed" })).attempt };
}

/** A fresh session in the bench for the agent (an open session keeps the terminal it started with). */
async function openTurn(attempt: RetainedCheckpointAttempt, client: SuperpipelineClient, deps: RemoteDriveDeps, seams: RemoteSeams,
  cwd: string, opening: string, startedAt: number): Promise<RemoteTurn> {
  const turn = await (seams.start ?? startRemoteTurn)({ ...seams.turn, client }, attempt, cwd, opening);
  const entry: Live = { turn, lastBeat: deps.now(), startedAt };
  live.set(liveKey(attempt), entry);
  watch(entry);
  return turn;
}

async function attach(attempt: RetainedCheckpointAttempt, client: SuperpipelineClient, deps: RemoteDriveDeps, seams: RemoteSeams,
  executor: Executor): Promise<DriveStep> {
  await client.heartbeat(attempt.claim);
  const update = seams.update ?? updateCheckpointRemote;
  const prior = parseRemoteState(attempt.row.remote);
  const issued = await certify(attempt, deps, seams, executor, "attach", async (key) => {
    if (prior && prior.publicKeyFingerprint !== key.publicKeyFingerprint) throw new CheckpointRefused("stale", "remote.identity.changed");
    if (prior?.attachRequestSHA256 === key.attachRequestSHA256) return attempt;
    return update(attempt, canonicalRemoteState({ ...key, user: "", address: "", workingDirectory: "", validBefore: "",
      agentAttachSent: false, attached: false, detached: false, dirtyTries: 0, resumed: false,
      ...(checksOnly(attempt) ? { copyBranch: copyBranch(attempt) } : {}) }));
  });
  if ("refusal" in issued) return failRemote(issued.attempt, issued.refusal, deps, seams, executor);
  const state = requireState(issued.attempt);
  const startedAt = deps.now();
  const next = await deps.advance(issued.attempt, { phase: "working", remote: canonicalRemoteState({ ...state, ...issued.credential,
    validBefore: issued.validBefore, attached: true, turnStartedAt: new Date(startedAt).toISOString() }) });
  // Opened only now: an open session keeps the terminal it started with, so it must start attached.
  if (next.send) await openTurn(next.attempt, client, deps, seams, issued.credential.workingDirectory, preface(attempt), startedAt);
  // Said once: the copy's branch stays on the forge after the copy is gone.
  if (next.send && state.copyBranch) await postCheckpointActivity(client, next.attempt, "check_branch",
    checkpointActivity("check_branch", { branch: state.copyBranch }));
  return { attempt: next.attempt };
}

/** The same key and the same bytes again, for a new certificate; the agent's node is given it. */
async function recertify(attempt: RetainedCheckpointAttempt, state: RemoteState, deps: RemoteDriveDeps, seams: RemoteSeams,
  executor: Executor, step: string) {
  return certify(attempt, deps, seams, executor, step, async (key) => {
    // A renewal never attaches a second key.
    if (key.publicKeyFingerprint !== state.publicKeyFingerprint || key.attachRequestSHA256 !== state.attachRequestSHA256)
      throw new CheckpointRefused("stale", "remote.identity.changed");
    return attempt;
  });
}

async function renew(attempt: RetainedCheckpointAttempt, state: RemoteState, deps: RemoteDriveDeps, seams: RemoteSeams,
  executor: Executor): Promise<RetainedCheckpointAttempt> {
  const issued = await recertify(attempt, state, deps, seams, executor, "renew");
  if ("refusal" in issued) throw new CheckpointRefused("uncertain", `remote.renew:refused.${issued.refusal.code}`);
  return (seams.update ?? updateCheckpointRemote)(issued.attempt, canonicalRemoteState({ ...requireState(issued.attempt),
    validBefore: issued.validBefore }));
}

/**
 * After a dirty finish the node fenced every session and SuperBench retired the agent's certificate:
 * attach again (a new certificate, pushed to the agent's node), then a fresh session, then the prompt.
 * Until the prompt is sent `retryPrompt` stays retained, so a pass that stops part way starts again here.
 */
async function reattach(attempt: RetainedCheckpointAttempt, state: RemoteState, client: SuperpipelineClient, deps: RemoteDriveDeps,
  seams: RemoteSeams, executor: Executor): Promise<DriveStep> {
  const key = liveKey(attempt);
  const prior = live.get(key);
  if (prior?.turn.alive()) await prior.turn.cancel("The bench fenced this session; the agent continues in a fresh one.");
  // The stage's one bound, retained: a hub restart since the first turn gets no fresh one.
  const startedAt = prior?.startedAt ?? turnStart(attempt, state);
  requireTurnTime(attempt, startedAt, deps);
  // A re-attach that failed asks both nodes and opens a session: it waits before the next try.
  const after = reattachAfter.get(key);
  if (after !== undefined && deps.now() < after) return { result: running(attempt) };
  try {
    // After a hub restart the fenced session is not this process's: it is confirmed closed first.
    if (!prior) await requireSessionsClosed(seams, attempt, executor);
    const issued = await recertify(attempt, state, deps, seams, executor, "reattach");
    if ("refusal" in issued) return failRemote(issued.attempt, issued.refusal, deps, seams, executor);
    const update = seams.update ?? updateCheckpointRemote;
    let current = await update(issued.attempt, canonicalRemoteState({ ...requireState(issued.attempt), validBefore: issued.validBefore }));
    const opening = [preface(attempt), state.retryPrompt, state.summary ? `Your earlier turn reported: ${state.summary}` : undefined]
      .filter((part): part is string => !!part).join("\n\n");
    await openTurn(current, client, deps, seams, state.workingDirectory, opening, startedAt);
    current = await update(current, canonicalRemoteState(without(requireState(current), "retryPrompt")));
    reattachAfter.delete(key);
    return { result: running(current) };
  } catch (error) {
    reattachAfter.set(key, deps.now() + REMOTE_REATTACH_RETRY_MS);
    throw error;
  }
}

/**
 * A hub restart left a working attempt with no turn in this process (a permission wait included: it
 * is not in the dispatch ledger). Once, while the station is online, its run not ended and the
 * stage's bound has time left, the agent is told to continue in a fresh session, and only:
 * - once every session on the station is confirmed closed (its node answered the close), so two
 *   agents never work in one bench;
 * - once the agent's node holds this attempt's attachment with a certificate outside the renewal
 *   window: otherwise the same key is certified again and attached (a definite refusal fails the run).
 * Anything short of that parks, unheartbeated, as for a lost agent, and the board reclaims the run.
 */
async function resume(attempt: RetainedCheckpointAttempt, state: RemoteState, client: SuperpipelineClient, deps: RemoteDriveDeps,
  seams: RemoteSeams, executor: Executor): Promise<DriveStep> {
  const startedAt = turnStart(attempt, state);
  requireTurnTime(attempt, startedAt, deps);
  if (state.resumed) throw new CheckpointRefused("uncertain", "remote.turn.absent");
  // A run the board ended takes no new session: the drive ends it (`endEndedRun`).
  if (await readRunEnded(client, attempt.claim)) throw new CheckpointRefused("uncertain", "remote.run_ended");
  const { acp, agent } = seams.turn;
  const station = await acp.stationReady({ stationId: executor.stationId, tenantId: attempt.row.tenantId, userId: agent.hubUserId });
  if (!station.ready) throw new CheckpointRefused("uncertain", "remote.turn.absent");
  await requireSessionsClosed(seams, attempt, executor);
  const update = seams.update ?? updateCheckpointRemote;
  let current = attempt;
  // An open session keeps the terminal it started with: it must start attached, with time on its certificate.
  const attached = await agentAttachedTo(executor.nodeId, executor.stationId, attempt.row.attemptId, deps);
  if (!attached || Date.parse(state.validBefore) - deps.now() < REMOTE_RENEW_BEFORE_MS) {
    const issued = await recertify(current, state, deps, seams, executor, "resume");
    if ("refusal" in issued) return failRemote(issued.attempt, issued.refusal, deps, seams, executor);
    current = await update(issued.attempt, canonicalRemoteState({ ...requireState(issued.attempt), validBefore: issued.validBefore }));
  }
  // Written before the open: however this pass ends, the turn is resumed at most once.
  current = await update(current, canonicalRemoteState({ ...requireState(current), resumed: true }));
  await openTurn(current, client, deps, seams, state.workingDirectory, `${preface(attempt)}\n\n${REMOTE_RESUME_PROMPT}`, startedAt);
  return { result: running(current) };
}

async function work(initial: RetainedCheckpointAttempt, client: SuperpipelineClient, deps: RemoteDriveDeps, seams: RemoteSeams,
  executor: Executor): Promise<DriveStep> {
  let attempt = initial;
  let state = requireState(attempt);
  if (state.retryPrompt !== undefined) return reattach(attempt, state, client, deps, seams, executor);
  const entry = live.get(liveKey(attempt));
  // No turn here: the hub restarted while the agent worked.
  if (!entry) return resume(attempt, state, client, deps, seams, executor);
  const now = deps.now();
  // Past the stage's bound the session is ended: nothing more is heartbeated or renewed, and the board reclaims the run.
  if (!entry.end && now - entry.startedAt >= turnBoundMs(attempt)) {
    await entry.turn.cancel("The remote bench stage's turn outlived its time limit.");
    entry.end = { stopReason: "timeout", handoff: {} };
  }
  if (entry.end?.stopReason === "end_turn") {
    // An agent that blocked or failed the run through the board tools ended it: no checkpoint is made.
    // Parked here, the drive reads the same answer and ends the run (`endEndedRun`), which detaches.
    if (await readRunEnded(client, attempt.claim)) throw new CheckpointRefused("uncertain", "remote.run_ended");
    const { prepared } = await retainedCheckpointSource(attempt);
    const turn = { ...entry.end.handoff, ...(state.summary ? { summary: joined(state.summary, entry.end.handoff.summary) } : {}) };
    // What the agent recorded for this run, read once here and retained with the finish: its handoff goes
    // to the bench in the finish report (as the turn's own always did), its outcome beside it.
    const recorded = await readRecordedHandoff(client, attempt);
    let request: string;
    try { request = finishRequest(attempt, prepared.binding_sha256, withRecorded(turn, recorded)); }
    catch (error) {
      noteCheckpoint("remote", "remote.handoff.size", meta(attempt), error);
      return failRemote(attempt, { code: "remote.handoff", evidence: JSON.stringify({ fields: Object.keys(recorded?.handoff ?? {}) }),
        reason: `Checkpoint failed: the handoff the agent recorded is larger than the bench's finish report carries ` +
          `(${BENCH_COORDINATOR_MAX_HANDOFF} bytes). Nothing was reported as a pass.` }, deps, seams, executor);
    }
    const verdict = recorded?.outcome === "changes-needed" && recorded.findings !== undefined
      ? { verdict: { outcome: "changes-needed" as const, findings: recorded.findings } } : {};
    const next = await deps.advance(attempt, { phase: "finish_pending", remote: canonicalRemoteState({ ...without(state, "verdict"),
      finishRequest: request, ...verdict }) });
    return { attempt: next.attempt };
  }
  // The turn ended without the agent ending it: nothing more is heartbeated, and the board reclaims the run.
  if (entry.end) throw new CheckpointRefused("uncertain", `remote.turn.${entry.end.stopReason}`);
  if (Date.parse(state.validBefore) - now < REMOTE_RENEW_BEFORE_MS) {
    try { attempt = await renew(attempt, state, deps, seams, executor); state = requireState(attempt); }
    catch (error) { noteCheckpoint("remote", "remote.renew", meta(attempt), error); }
  }
  // Only while the agent is alive and its node still holds this attempt's attachment.
  if (now - entry.lastBeat >= REMOTE_HEARTBEAT_MS && entry.turn.alive() &&
    await agentAttachedTo(executor.nodeId, executor.stationId, attempt.row.attemptId, deps)) {
    await client.heartbeat(attempt.claim);
    entry.lastBeat = now;
  }
  return { result: running(attempt) };
}

/** Whether the bench host's node serves `discard` (`bench.remote.discard`). Any failure to read it is "no". */
async function nodeCanDiscard(attempt: RetainedCheckpointAttempt, deps: RemoteDriveDeps): Promise<boolean> {
  const nodeId = attempt.profile.target.node_id;
  try {
    const caps = deps.capabilities ? await deps.capabilities(attempt.row.tenantId, nodeId)
      : (await db.select({ capabilities: nodes.capabilities }).from(nodes)
        .where(and(eq(nodes.tenantId, attempt.row.tenantId), eq(nodes.id, nodeId))))[0]?.capabilities;
    return Array.isArray(caps) && caps.includes(REMOTE_DISCARD_CAPABILITY);
  } catch (error) {
    noteCheckpoint("remote", "remote.discard.capability", meta(attempt), error);
    return false;
  }
}

/** The sentence after a discard, for any failure that follows it: what was removed and kept. */
const afterDiscard = (state: RemoteState) => state.discarded
  ? ` Before that, the workspace was returned to its last checkpoint (${discardWords(state.discarded)}).` : "";
const withDiscard = (reason: string, state: RemoteState) => {
  const after = afterDiscard(state);
  return after ? reason.replace(/ Nothing was reported as a pass\.$/, `${after} Nothing was reported as a pass.`) : reason;
};

/** The failure when the agent left a dirty tree past its retries and nothing discarded it: the lease stays held for an operator. */
const dirtyFailure = (message: string): Refusal["reason"] =>
  `Checkpoint failed: the agent ended its turn ${REMOTE_DIRTY_RETRIES + 1} times with uncommitted or untracked files ` +
  `in the workspace, so the bench could not be checkpointed${said(message)}. Nothing was reported as a pass.`;

/**
 * Why SuperBench would not discard, by its own words (docs/workspace-api.md, Discard): each precondition is
 * named, and the lease stays held for an operator. Matched on SuperBench's refusal text, which is fixed.
 */
const DISCARD_CONFLICTS: ReadonlyArray<[string, string, string]> = [
  ["workspace has no confirmed checkpoint", "discard.no_checkpoint", "the workspace has no confirmed checkpoint to return to"],
  ["the workspace root holds entries outside its members", "discard.root_entries",
    "the workspace root holds entries outside its repositories, which a discard does not remove"],
  ["a member has unmerged paths", "discard.unmerged", "a repository has unmerged paths, which a discard cannot keep"],
  ["the changes are too large to keep", "discard.too_large", "the changes are too large for SuperBench to keep"],
  ["workspace already matches its checkpoint", "discard.nothing", "SuperBench found nothing to discard, though the checkpoint found the tree dirty"],
];
function discardRefusal(response: BenchCoordinatorResponse): Refusal {
  const code = response.state === "refused" && "code" in response ? response.code : response.state;
  const message = benchMessage(response) ?? "";
  const lead = `Checkpoint failed: the agent ended its turn ${REMOTE_DIRTY_RETRIES + 1} times with uncommitted or untracked files, and `;
  const held = " The bench is held for an operator. Nothing was reported as a pass.";
  if (code === "in_doubt") return { code: "discard.in_doubt", evidence: JSON.stringify(response),
    reason: `Checkpoint failed: SuperBench's discard of the agent's uncommitted files did not finish${said(message)}; ` +
      "the workspace must be inspected before its bench is released. Nothing was reported as a pass." };
  const known = code === "conflict" ? DISCARD_CONFLICTS.find(([prefix]) => message.startsWith(prefix)) : undefined;
  if (known) return { code: known[1], evidence: JSON.stringify(response), reason: `${lead}SuperBench could not discard them: ${known[2]}.${held}` };
  return { code: `discard.${code}`, evidence: JSON.stringify(response),
    reason: `${lead}SuperBench refused to discard them (${code})${said(message)}.${held}` };
}

/**
 * Past the agent's retries, SuperBench's discard (once): the workspace returns to its last confirmed
 * checkpoint, what it removed is kept and named, and the finish is sent again with the same handoff and
 * `discarded`. A SuperBench without the operation (`unsupported`) fails the run as before.
 */
async function discard(attempt: RetainedCheckpointAttempt, state: RemoteState, deps: RemoteDriveDeps, seams: RemoteSeams,
  executor: Executor): Promise<DriveStep> {
  if (!state.discardRequest || !state.finishRequest) throw new CheckpointRefused("source", "remote.state");
  const response = await benchCall(attempt, state.discardRequest, deps);
  if (response.state === "discarded") {
    const { prepared } = await retainedCheckpointSource(attempt);
    const request = finishRequest(attempt, prepared.binding_sha256, retainedHandoff(state.finishRequest), response.discard);
    noteCheckpoint("remote", "remote.discarded", { ...meta(attempt), discard: response.discard.id });
    return { attempt: await (seams.update ?? updateCheckpointRemote)(attempt,
      canonicalRemoteState({ ...state, discarded: response.discard, finishRequest: request })) };
  }
  if (response.state !== "refused" || !("code" in response) || BENCH_PARKED.has(response.code))
    throw new CheckpointRefused("uncertain", `remote.discard:${why(response)}`);
  // An older SuperBench: today's path, the lease held for an operator.
  if (response.code === "unsupported") return failRemote(attempt, { code: "remote.dirty", evidence: JSON.stringify(response),
    reason: dirtyFailure(state.dirtyMessage ?? "") }, deps, seams, executor);
  return failRemote(attempt, discardRefusal(response), deps, seams, executor);
}

async function finish(attempt: RetainedCheckpointAttempt, client: SuperpipelineClient, deps: RemoteDriveDeps, seams: RemoteSeams,
  executor: Executor): Promise<DriveStep> {
  const state = requireState(attempt);
  if (!state.finishRequest) throw new CheckpointRefused("source", "remote.state");
  await client.heartbeat(attempt.claim);
  if (state.discardRequest && !state.discarded) return discard(attempt, state, deps, seams, executor);
  // Safe to repeat: a finish whose reply was lost answers its completion again.
  const response = await benchCall(attempt, state.finishRequest, deps);
  if (response.state === "completed") {
    // As for a one-shot run: a completion that can never become a pass fails the run rather than parking.
    try { await buildCheckpointSettlement(attempt, response.completion); }
    catch (error) {
      const ruling = classifySettlementRefusal(error, response.completion);
      if (!ruling) throw error;
      return failRemote(attempt, { code: ruling.code, reason: withDiscard(ruling.reason, state), evidence: JSON.stringify(response) },
        deps, seams, executor);
    }
    const done = await deps.advance(attempt, { phase: "completed", completion: canonicalCheckpoint(response.completion) });
    if (!done.send) return { attempt: done.attempt };
    // A fresh session for whatever the station does next: the one that worked in the bench is ended.
    return { attempt: await endRemote(done.attempt, deps, seams, executor, "The remote bench stage is finished.") };
  }
  if (response.state === "refused" && "code" in response && response.code === "dirty") {
    const message = "detail" in response && response.detail?.message ? redact(response.detail.message) : "";
    if (state.dirtyTries >= REMOTE_DIRTY_RETRIES) {
      // Once, where the bench host's node can: SuperBench keeps and removes what the agent left.
      if (!state.discarded && await nodeCanDiscard(attempt, deps)) {
        const { prepared } = await retainedCheckpointSource(attempt);
        const fenced = live.get(liveKey(attempt));
        if (fenced) await fenced.turn.cancel("The bench fenced this session to check the workspace.");
        return { attempt: await (seams.update ?? updateCheckpointRemote)(attempt, canonicalRemoteState({ ...state,
          discardRequest: discardRequest(attempt, prepared.binding_sha256), ...(message ? { dirtyMessage: message.slice(0, 2048) } : {}) })) };
      }
      return failRemote(attempt, { code: "remote.dirty", evidence: JSON.stringify(response),
        reason: withDiscard(dirtyFailure(message), state) }, deps, seams, executor);
    }
    // The fenced session is over; the next pass attaches again and opens a fresh one (`reattach`).
    const fenced = live.get(liveKey(attempt));
    if (fenced) await fenced.turn.cancel("The bench fenced this session to check the workspace.");
    const summary = summaryOf(state.finishRequest);
    const prompt = checksOnly(attempt) ? REMOTE_CHECK_DIRTY_PROMPT : REMOTE_DIRTY_PROMPT;
    const next = await deps.advance(attempt, { phase: "working", remote: canonicalRemoteState({ ...without(state, "finishRequest"),
      dirtyTries: state.dirtyTries + 1, retryPrompt: message ? `${prompt} SuperBench said: ${message}` : prompt,
      ...(summary ? { summary } : {}) }) });
    return { attempt: next.attempt };
  }
  if (response.state === "refused" && "code" in response && response.code === "committed") {
    return failRemote(attempt, { code: "remote.committed", evidence: JSON.stringify(response),
      reason: withDiscard("Checkpoint failed: this checks-only stage made a commit in its copy of the card's workspace" +
        `${said(benchMessage(response) ?? "")}; a checking stage makes no commit. The copy was removed and the card's bench is unchanged. ` +
        "Nothing was reported as a pass.", state) }, deps, seams, executor);
  }
  // A checks-only stage's copy the node could not release: named by its key, held for an operator like a held bench.
  const copy = response.state === "refused" && "detail" in response ? heldCopyKey(response.detail?.message) : undefined;
  if (copy) return failRemote(attempt, { code: "remote.copy_held", evidence: JSON.stringify(response),
    reason: withDiscard(`Checkpoint failed: SuperBench refused to release this checks-only stage's copy of the card's workspace ` +
      `(${copy}), so it is held for an operator, as a held bench is; the card's bench was not settled. Nothing was reported as a pass.`, state) },
  deps, seams, executor);
  if (response.state === "refused" && "code" in response && !BENCH_PARKED.has(response.code)) {
    const message = "detail" in response && response.detail?.message ? said(response.detail.message) : "";
    return failRemote(attempt, { code: response.code, evidence: JSON.stringify(response),
      reason: withDiscard(`Checkpoint failed: the bench refused to checkpoint the agent's work (${response.code})${message}. ` +
        "Nothing was reported as a pass.", state) }, deps, seams, executor);
  }
  throw new CheckpointRefused("uncertain", `remote.finish:${why(response)}`);
}

/** One pass of a remote phase (`attach_pending`, `working`, `finish_pending`). Only a remote profile has one. */
export async function driveRemotePhase(attempt: RetainedCheckpointAttempt, client: SuperpipelineClient, deps: RemoteDriveDeps): Promise<DriveStep> {
  const executor = attempt.profile.executor;
  if (!isRemoteProfile(attempt.profile) || !executor) throw new CheckpointRefused("source", "retained.phase");
  const seams = deps.remote;
  if (!seams) throw new CheckpointRefused("unavailable", "remote.unconfigured");
  // Detached (its run ended, its profile was replaced): the agent's work is over. Nothing attaches, resumes or finishes it.
  if (parseRemoteState(attempt.row.remote)?.detached) throw new CheckpointRefused("uncertain", "remote.detached");
  switch (attempt.row.phase) {
    case "attach_pending": return attach(attempt, client, deps, seams, executor);
    case "working": return work(attempt, client, deps, seams, executor);
    case "finish_pending": return finish(attempt, client, deps, seams, executor);
    default: throw new CheckpointRefused("source", "retained.phase");
  }
}

/**
 * Whether a remote attempt holds this station (operator decision 2): from its claim until its finish,
 * and, whatever its phase, while the agent's node may still point the station at the bench (an attach
 * was sent and no detach is confirmed). Every roster loop for a held station skips its claims, and an
 * ordinary session refuses to open on it. A row that cannot be read counts as busy.
 */
export async function stationBenchBusy(tenantId: string, stationId: string): Promise<boolean> {
  const rows = await db.select({ profile: checkpointDispatches.profile, phase: checkpointDispatches.phase, remote: checkpointDispatches.remote })
    .from(checkpointDispatches).where(and(eq(checkpointDispatches.tenantId, tenantId), or(inArray(checkpointDispatches.phase, HOLDING_PHASES),
      sql`${checkpointDispatches.remote} IS NOT NULL AND (${checkpointDispatches.remote}::jsonb ->> 'detached') = 'false'`)));
  return rows.some((row) => {
    try {
      const profile = parseCheckpointProfile(parseCheckpointJSON(encode(row.profile)));
      if (profile.target.station_id !== stationId || !isRemoteProfile(profile)) return false;
      return HOLDING_PHASES.includes(row.phase) || mayBeAttached(parseRemoteState(row.remote));
    } catch (error) { noteCheckpoint("remote", "remote.busy.profile", { tenantId, stationId }, error); return true; }
  });
}
