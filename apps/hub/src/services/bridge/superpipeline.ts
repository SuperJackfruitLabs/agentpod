/**
 * A client for superpipeline's agent contract — the surface a `spa_` token reaches,
 * and nothing else.
 *
 * ## Why this is not `@superpipeline/agent-sdk`
 *
 * The SDK speaks `spa_` bearer auth and has `context(work)`, and this client
 * mirrors its method names. It is not used here, for three reasons in
 * descending order of finality:
 *
 * 1. **It is not published.** `packages/agent-sdk/package.json` is
 *    `"private": true` with `"main": "./src/index.ts"`, and `@superpipeline/agent-sdk`
 *    is a 404 on npm. There is no way to depend on it from another repo short
 *    of vendoring the file — and vendoring an unversioned copy is worse than an
 *    honest reimplementation, because it looks like a dependency.
 * 2. **The wire is the contract, and it is treaty's.** The two repositories
 *    agree through `agent-work.v1` and `decisions.v1` in
 *    `@superjackfruitlabs/treaty-contracts`: SuperPipeline validates what it
 *    serves against them, and this client's tests run their cases through it
 *    (`superpipeline.contract.test.ts`). A shared client package would couple
 *    two deploy pipelines with very different cadences for no more agreement
 *    than that.
 * 3. **Its run verbs return the raw response.** `heartbeat`/`activity`/
 *    `complete` hand back an `HttpResponse` and never throw, so a 403 and a 409
 *    are equally easy to ignore — and telling those two apart is the whole
 *    reason requirement 2 exists. It also has no `submitForReview`, and its
 *    `AgentActivity` has no `result`, which is where a tool call's output has
 *    to go.
 *
 * ## The two failures this client refuses to blur
 *
 * superpipeline checks identity **before** the lease (board-do.ts:1746-1766) so that
 * these never collapse into one another:
 *
 * - **403 `NOT_RUN_OWNER`** — the run belongs to another agent. A bug in the
 *   caller. Retrying repeats the hijack.
 * - **409 `STALE_LEASE`** — the lease lapsed and the card has been re-queued.
 *   Stop working; someone else has it.
 *
 * Both are surfaced as `code` on the thrown error, and classified by code
 * rather than by status, because superpipeline answers 403 for
 * `SEPARATION_OF_DUTIES` and 409 for `GATE_NOT_PENDING` as well.
 */

import { CARD_CHOICE_CHECKPOINT_PROTOCOLS, CHECKPOINT_CLAIM_PROTOCOL, CheckpointClaimRefused, type CheckpointClaimProtocols, readCheckpointClaim, refuseLegacyCheckpoint, parsePendingCheckpointClaim, validateCheckpointContext, type PendingCheckpointClaim } from "./checkpoint-claim";
import type { BoardActivity } from "./coalesce";
import type { ElicitationPendingItem, GatePendingItem } from "./deliveries";
import { context, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { tracer } from "../../telemetry/otel";
import { injectTraceHeaders } from "../../telemetry/propagation";

/** Injected so the client runs in a test with no network and no wrangler. */
export type Fetcher = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ status: number; ok: boolean; json(): Promise<unknown> }>;

/**
 * Global `fetch`, narrowed to the shape the client injects.
 *
 * Lives beside `Fetcher` rather than in each caller so that the bridge loop and
 * the gate sweep reach a board through the same adapter — two of these would be
 * two places for a header or a status to be handled differently.
 */
/**
 * How long a single superpipeline call may take before it is abandoned.
 *
 * Generous, because a claim is allowed to be slow: it wakes a Durable Object, which can cold
 * start. It exists to bound the pathological case, not to police the normal one — measured
 * from infra, an ordinary refusal returns in about a third of a second.
 */
export const SUPERPIPELINE_REQUEST_TIMEOUT_MS = 30_000;

/**
 * A bare `fetch` here had no timeout, so a request that was sent and never answered blocked the
 * bridge's claim loop **forever, and silently** — no log line, no error, no retry. Observed on
 * 2026-09-08: one cycle at 05:52:30 and then nothing, with the connection to Cloudflare still
 * ESTABLISHED and both queues empty.
 *
 * `AbortSignal.timeout` actually cancels the request rather than merely giving up waiting on it,
 * so a hung call releases its socket instead of leaking one per cycle.
 */
export const fetchAdapter: Fetcher = async (url, init) => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(SUPERPIPELINE_REQUEST_TIMEOUT_MS) });
  return { status: res.status, ok: res.ok, json: () => res.json() };
};

export interface ClaimOptions {
  maxConcurrency?: number;
  profileKey?: string;
  checkpointProtocol?: typeof CHECKPOINT_CLAIM_PROTOCOL;
  /**
   * Every checkpoint claim protocol this claimant speaks, beside `checkpointProtocol`: only
   * `[v1, v2]`, sent by a bench stage whose cards choose their repositories, so the board offers it
   * stages with `cardCheckpointPolicy`. Absent for every other claimant, whose body is unchanged.
   */
  checkpointProtocols?: CheckpointClaimProtocols;
  checkpointOnly?: boolean;
}

export interface SuperpipelineClientOptions {
  baseUrl: string;
  boardId: string;
  /** The agent's own credential. Decision 3: an agent's authority is its own. */
  token: string;
  /** Trusted station-plane resolver, never an arbitrary configured JWT. */
  credential?: () => Promise<string>;
  /**
   * Called once the board answered a claim request (a card or none): the credential was accepted
   * for claiming. The roster uses it to forget a switched row's previous token. Never throws into
   * the claim: its own failure is the caller's to log.
   */
  onClaimAccepted?: () => void;
  fetch: Fetcher;
}

export interface ClaimedCard {
  id: string;
  title: string;
  spec?: unknown;
  currentStageKey?: string;
  state?: string;
  /** Increments on **claim**, not on reclaim (spike RQ4). */
  attemptCount?: number;
}

/**
 * A stage as the board reports it on a claim or a run context.
 *
 * `instructions` is the stage's standing rule for every card that reaches it
 * (superpipeline `StageDef.instructions`). It is typed here rather than left to
 * survive the `as RunContext` cast on its own: it reached the prompt for a while
 * only because nothing along the path parsed, and a field that works by accident
 * is one refactor away from silently not working.
 */
export interface RunStage {
  key: string;
  name: string;
  instructions?: string;
  /** An explicit execution boundary; never ordinary prompt metadata. */
  checkpointPolicy?: unknown;
}

/** Why the last attempt at this stage died, as the board says on a claim (agent-work.v1). */
export interface ClaimLastFailure {
  reason: string;
  agentId: string;
  stageKey: string;
  endedAt: string;
}

export interface ClaimedWork {
  runId: string;
  leaseEpoch: number;
  card: ClaimedCard;
  stage: RunStage | null;
  handoff: unknown;
  checkpointClaim?: PendingCheckpointClaim;
  /** Present when the board said why the last attempt at this stage died. */
  lastFailure?: ClaimLastFailure;
}

/**
 * What a claim came to: work, or none and the board's reason. `reason` is open (agent-work.v1
 * ClaimReason: `no_matching_card`, `board_over_budget`, `concurrency_reached`, … and reasons the
 * board adds later), so it is a string to log, never a branch; null when the board gave none.
 */
export type ClaimOutcome = { work: ClaimedWork } | { work: null; reason: string | null };

export interface RunReference {
  id: string;
  url: string;
  title: string | null;
  provider: string;
  sourceType: string;
}

/**
 * One question this run asked a human, as the run read surface returns it.
 *
 * `answer.option` is the **`name`** of the option that was chosen — superpipeline's
 * own spelling, which is why the bridge sends ACP's `optionId` as `name` when
 * it asks (see `permission.ts`).
 *
 * `cancelled` covers every way a question dies: the run ended or was reclaimed,
 * a human moved the card, or a newer question superseded it. superpipeline has no
 * separate "superseded" status, so all of them mean the same thing to a waiting
 * agent — stop waiting, nobody is going to answer this.
 */
export interface RunElicitation {
  runId?: string; cardId?: string; stageKey?: string;
  strictDecision?: {version:1;request_id:string;decision_digest:string;expires_at:number};
  id: string;
  question: string;
  signal?: string | null;
  options?: Array<{ name: string; title: string }>;
  status: "pending" | "answered" | "cancelled";
  answer: {
    option?: string | null;
    text?: string | null;
    /** The board's own user id for the person who answered. */
    answeredBy: string;
    /** That person's suite principal, as the board maps it (users.external_id); null when unlinked. */
    answeredByPrincipal?: string | null;
    answeredAt: string;
  } | null;
  createdAt: string;
}

/**
 * `GET /v1/boards/:boardId/runs/:runId` — re-readable, no lease required.
 *
 * Authorized by "the run belongs to the agent that claimed it", so a waiting
 * agent reads its own answer with the credential it already holds. Deliberately
 * not lease-gated, which is also why a run whose lease lapsed can still see
 * that its question was cancelled.
 */
export interface RunContext {
  run: {
    runId: string;
    cardId: string;
    stageKey: string;
    leaseEpoch: number;
    status: string;
    outcome: string | null;
    startedAt: string;
    endedAt: string | null;
    /** Original run output/verdict, never the current card handoff. */
    handoff?: unknown;
    completion?: unknown;
    /**
     * On a checkpoint stage: the handoff and outcome the agent recorded with `superpipeline_complete`
     * under this lease (SuperPipeline does not settle the stage for it). Absent when none was recorded,
     * or on a board that predates it. Read by checkpoint-remote.ts.
     */
    handoffDraft?: unknown;
  };
  card: ClaimedCard;
  stage: RunStage | null;
  handoff: unknown;
  references: RunReference[];
  /** Every question this run asked, oldest first. Absent on older deployments. */
  elicitations?: RunElicitation[];
  /**
   * The newest comments on the card, oldest first (superpipeline card comments). Absent on a
   * deployment that predates comments — and the prompt must then not mention them.
   */
  comments?: RunComment[];
  /** How many older comments were left out of `comments`. */
  commentsOmitted?: number;
}

/** superpipeline's `CommentView`, as the run context carries it. */
export interface RunComment {
  id: string;
  cardId: string;
  author: { kind: "human" | "agent"; id: string; name: string | null };
  body: string;
  createdAt: string;
  deletedAt: string | null;
}

/** The lease a run verb is authorized by. */
export interface RunLease {
  runId: string;
  leaseEpoch: number;
}

/** A refusal from the board, carrying superpipeline's own error code when it sent one. */
export class SuperpipelineApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    /** superpipeline's `BoardErrorCode`, or null when the body carried none. */
    readonly code: string | null,
    message: string,
  ) {
    super(message);
    this.name = "SuperpipelineApiError";
  }
}

/**
 * The lease lapsed: the card has been re-queued and may already be someone
 * else's. Stop work — and, because superpipeline fences its own state but nothing
 * fences the machine, end the ACP session too.
 */
export function isLeaseSuperseded(err: unknown): boolean {
  return err instanceof SuperpipelineApiError && err.code === "STALE_LEASE";
}

/**
 * The run belongs to another agent. Never a retry: the call was understood and
 * permanently refused, and repeating it is repeating the hijack.
 */
export function isForeignRun(err: unknown): boolean {
  return err instanceof SuperpipelineApiError && err.code === "NOT_RUN_OWNER";
}

/**
 * The board did not answer for itself: a 5xx (a redeploy's gateway 502, a crash) or a call that
 * timed out. It says nothing about the lease, so it is retried and never ends work by itself; a
 * lease that really lapsed answers STALE_LEASE once the board is back.
 */
export function isTransientBoardError(err: unknown): boolean {
  if (err instanceof SuperpipelineApiError) return err.status >= 500;
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

/**
 * The board refused a question's decision envelope — a per-option meaning or scope, or the
 * `harness-permission/v1` subject. A board without per-option meanings ignores both keys (it reads
 * an option's name and title only), so this is a board that understands them and disagreed.
 */
export function isEnvelopeRefusal(err: unknown): boolean {
  return err instanceof SuperpipelineApiError && (err.code === "INVALID_APPROVAL_SUBJECT" || err.code === "INVALID_ELICITATION");
}

/** superpipeline replies `{error: {ok:false, code, message}}`, or `{error: "…"}`. */
function readError(body: unknown): { code: string | null; message: string } {
  const e = (body as { error?: unknown } | null)?.error;
  if (typeof e === "string") return { code: null, message: e };
  if (e && typeof e === "object") {
    const o = e as { code?: unknown; message?: unknown };
    return {
      code: typeof o.code === "string" ? o.code : null,
      message: typeof o.message === "string" ? o.message : "",
    };
  }
  return { code: null, message: "" };
}

/** A request path with its ids replaced, for span names. Never a raw path: ids in names are cardinality. */
export function pathTemplate(path: string): string {
  const segs = path.split("?")[0]!.split("/");
  return segs
    .map((seg, i) => {
      const prev = segs[i - 1];
      if (prev === "boards") return "{boardId}";
      if (prev === "runs") return "{runId}";
      if (prev === "gates" && seg !== "pending") return "{gateId}";
      return seg;
    })
    .join("/");
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

export class SuperpipelineClient {
  private readonly baseUrl: string;
  private readonly boardId: string;
  private readonly token: string;
  private readonly credential?: () => Promise<string>;
  private readonly onClaimAccepted?: () => void;
  private readonly fetch: Fetcher;

  constructor(opts: SuperpipelineClientOptions) {
    if (!opts.credential && !opts.token.startsWith("spa_")) {
      throw new Error(
        'SuperpipelineClient: token must be a superpipeline agent token ("spa_…"), minted via "Connect an agent"',
      );
    }
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.boardId = opts.boardId;
    if (opts.credential && opts.token !== "") throw new Error("Ambiguous bridge credential source");
    this.token = opts.token;
    this.credential = opts.credential;
    this.onClaimAccepted = opts.onClaimAccepted;
    this.fetch = opts.fetch;
  }

  private async headers(): Promise<Record<string, string>> {
    // Bearer only. The spike sent `X-Tenant-Id: tnt_dev` because no
    // agent-readable read existed; a deployed superpipeline rejects dev headers, so
    // sending one is a bug that surfaces only against production.
    return { "Content-Type": "application/json", Authorization: `Bearer ${this.credential ? await this.credential() : this.token}` };
  }

  /**
   * A traced call when there is a trace to join (a dispatch, an HTTP request), an untraced one
   * otherwise. The bridge polls `claims` every five seconds per agent, and a root span per poll
   * would fill the trace store with nothing.
   */
  private async send(method: "GET" | "POST" | "PUT", path: string, body?: unknown, beforeSend?: () => Promise<void>): Promise<unknown> {
    if (!trace.getSpan(context.active())) { const headers = await this.headers(); await beforeSend?.(); return this.request(method, path, body, headers); }
    const template = pathTemplate(path);
    const runId = /\/runs\/(run_[^/?]+)/.exec(path)?.[1];
    return tracer().startActiveSpan(
      `${method} ${template}`,
      {
        kind: SpanKind.CLIENT,
        attributes: {
          "http.request.method": method,
          "url.template": template,
          "server.address": hostOf(this.baseUrl),
          ...(runId ? { "run.id": runId } : {}),
        },
      },
      async (span) => {
        try {
          const headers = await this.headers();
          await beforeSend?.();
          injectTraceHeaders(headers);
          return await this.request(method, path, body, headers, (status) => {
            span.setAttribute("http.response.status_code", status);
            if (status >= 400) span.setStatus({ code: SpanStatusCode.ERROR });
          });
        } catch (err) {
          span.setStatus({ code: SpanStatusCode.ERROR });
          throw err;
        } finally {
          span.end();
        }
      },
    );
  }

  private async request(
    method: "GET" | "POST" | "PUT",
    path: string,
    body: unknown,
    headers: Record<string, string>,
    onStatus: (status: number) => void = () => {},
  ): Promise<unknown> {
    const res = await this.fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    onStatus(res.status);
    if (res.ok) return res.json();

    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      // A non-JSON body is a proxy or a crash; the status is the whole story.
    }
    const { code, message } = readError(parsed);
    throw new SuperpipelineApiError(
      res.status,
      path,
      code,
      `${method} ${path} failed with ${res.status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`,
    );
  }

  /** Claim the next ready card, or null when there is none. `claimNext` also says why there was none. */
  async claim(opts: ClaimOptions = {}): Promise<ClaimedWork | null> {
    return (await this.claimNext(opts)).work;
  }

  /**
   * Claim the next ready card, or say why there is none.
   *
   * `{claimed:false}` carries the board's `reason` (agent-work.v1 ClaimReason): an empty queue,
   * an over-budget board and an agent at its concurrency cap are told apart there, so the reason
   * is kept for the caller to log rather than dropped. It is the board's word, passed on as is;
   * a reason this hub does not know is still just "nothing to claim now".
   *
   * A refusal is an error, never "nothing available": a rejected token that
   * looked like an empty queue would poll forever and report healthy.
   */
  async claimNext(opts: ClaimOptions = {}): Promise<ClaimOutcome> {
    const chooses = opts.checkpointProtocols !== undefined;
    if (chooses && (opts.checkpointProtocols?.length !== CARD_CHOICE_CHECKPOINT_PROTOCOLS.length ||
      opts.checkpointProtocols.some((p, i) => p !== CARD_CHOICE_CHECKPOINT_PROTOCOLS[i])))
      throw new CheckpointClaimRefused("unsupported");
    // Refuse unsupported opt-in before network effects.
    readCheckpointClaim(undefined, opts.checkpointProtocol, this.boardId, chooses);
    if (opts.checkpointOnly !== undefined && (typeof opts.checkpointOnly !== "boolean" ||
      (opts.checkpointOnly && opts.checkpointProtocol !== CHECKPOINT_CLAIM_PROTOCOL)))
      throw new CheckpointClaimRefused("unsupported");
    const body: Record<string, unknown> = {};
    if (opts.checkpointOnly !== undefined) body.checkpointOnly = opts.checkpointOnly;
    if (opts.checkpointProtocol !== undefined) body.checkpointProtocol = opts.checkpointProtocol;
    if (chooses) body.checkpointProtocols = [...CARD_CHOICE_CHECKPOINT_PROTOCOLS];
    if (opts.maxConcurrency !== undefined) body.maxConcurrency = opts.maxConcurrency;
    if (opts.profileKey !== undefined) body.profileKey = opts.profileKey;

    // No agentId, no capabilities: the token carries the agent's identity and
    // its registered capabilities, and a client-asserted identity is a request
    // to be treated as someone else.
    const res: unknown = await this.send("POST", `/v1/boards/${this.segment(this.boardId)}/claims`, body);
    this.onClaimAccepted?.();

    const checkpointClaim = readCheckpointClaim(res, opts.checkpointProtocol, this.boardId, chooses);
    if (opts.checkpointOnly && isRecord(res) && res.claimed === true && !checkpointClaim)
      throw new CheckpointClaimRefused("required");
    if (!isClaimed(res)) return { work: null, reason: isRecord(res) && typeof res.reason === "string" ? res.reason : null };
    const lastFailure = lastFailureOf(res.lastFailure);
    return {
      work: {
        runId: res.runId,
        leaseEpoch: res.leaseEpoch,
        card: res.card,
        stage: res.stage ?? null,
        handoff: res.handoff ?? null,
        ...(checkpointClaim ? { checkpointClaim } : {}),
        ...(lastFailure ? { lastFailure } : {}),
      },
    };
  }

  /**
   * `GET /v1/boards/:boardId` — the board's stages as it stores them, each a record with its `key`.
   * Read-only; for the bench doctor, which compares a stage's stored checkpoint policy. Needs the
   * `read` scope.
   */
  async boardStages(): Promise<Array<Record<string, unknown> & { key: string }>> {
    const res: unknown = await this.send("GET", `/v1/boards/${this.segment(this.boardId)}`);
    const stages: unknown[] = isRecord(res) && Array.isArray(res.stages) ? res.stages : [];
    return stages.filter((stage): stage is Record<string, unknown> & { key: string } =>
      isRecord(stage) && typeof stage.key === "string");
  }

  /** A path segment, encoded: an id is data, never more path. */
  private segment(id: string): string {
    return encodeURIComponent(id);
  }

  /**
   * Re-read a run this agent owns: the card, its stage, the upstream handoff
   * and the card's references. No lease required, so a finished run stays
   * readable — which is what lets the bridge check what a previous attempt was
   * asked to do before deciding to repeat it.
   */
  async context(runId: string, checkpointClaim?: PendingCheckpointClaim): Promise<RunContext> {
    const pending = checkpointClaim === undefined ? undefined : parsePendingCheckpointClaim(checkpointClaim);
    const result = await this.send("GET", `/v1/boards/${this.segment(this.boardId)}/runs/${this.segment(runId)}`);
    if (pending) validateCheckpointContext(result, pending, this.boardId, runId);
    else refuseLegacyCheckpoint(result);
    // Checked where every reader leans on it: the run, and the card's id and title. The rest is
    // typed as agent-work.v1's RunContext has it and read field by field by each caller.
    if (!isRunContext(result)) throw new Error(`GET runs/${runId}: the board's run context is not one`);
    return result;
  }

  /**
   * The run as the board reports it, unvalidated (GET runs/:runId). Read only to learn whether the
   * board has ended the run or unbound its card (checkpoint-run-ended.ts); never a work context.
   */
  async runRecord(runId: string): Promise<unknown> {
    return await this.send("GET", `/v1/boards/${this.segment(this.boardId)}/runs/${this.segment(runId)}`);
  }

  /** The runs of the card this run holds (superpipeline GET runs/:runId/attempts): the run's own
   * card only, never another; read-only. */
  async attempts(runId: string): Promise<unknown> {
    return await this.send("GET", `/v1/boards/${this.segment(this.boardId)}/runs/${this.segment(runId)}/attempts`);
  }

  /** The board this client works; read by the board-read scope guard. */
  get board(): string {
    return this.boardId;
  }

  /** Original live run reference only; the Pipeline hint remains unverified. */
  /** Idempotent reference on the run's own card (superpipeline POST runs/:runId/references).
   * The card route is a human route; an agent links what it produced through its run. */
  async addRunReference(
    run: { runId: string; leaseEpoch: number },
    input: { url: string; title: string; provider: "superlibrary" },
  ): Promise<unknown> {
    return this.send(
      "POST",
      `/v1/boards/${this.segment(this.boardId)}/runs/${this.segment(run.runId)}/references`,
      { leaseEpoch: run.leaseEpoch, ...input },
    );
  }

  async addEvidenceReference(
    runId: string,
    input: {
      leaseEpoch: number;
      cardId: string;
      stageKey: string;
      export_id: string;
      manifest_sha256: string;
    },
  ): Promise<{ reference_id: string; verification: "unverified" }> {
    const result: unknown = await this.send(
      "POST",
      `/v1/boards/${this.segment(this.boardId)}/runs/${this.segment(runId)}/evidence-reference`,
      input,
    );
    if (
      !isRecord(result) ||
      typeof result.reference_id !== "string" ||
      result.verification !== "unverified"
    )
      throw Error("Invalid evidence reference receipt");
    return { reference_id: result.reference_id, verification: "unverified" };
  }

  /**
   * Every gate on this board still waiting on a human.
   *
   * The read half of the reconciliation sweep. superpipeline pushes a gate when it
   * opens and dead-letters the delivery after five attempts, at which point
   * the gate is silent on both sides — the card blocked on an approval nobody
   * was told about. This is how the hub asks instead of waiting to be told.
   *
   * Authenticated with the agent's own `spa_` token. The board snapshot
   * carries the same gates and is a human route; reaching it would mean
   * minting an assertion for a person on a timer, and the property that makes
   * assertions safe is that their subject is never chosen by the caller.
   *
   * A refusal throws. "No gates pending" and "this token is rejected" have the
   * same shape and opposite meanings, and reporting the second as the first is
   * how a floor beneath push becomes a floor that was never there.
   */
  /**
   * One gate, including how it was decided — `GET …/gates/:gateId` (superpipeline#116).
   *
   * `pendingGates` answers only what is still waiting, which is exactly not the question the
   * sweep has: a gate that vanished from that list was decided, and the room card it left behind
   * has to say WHICH way. Null on any refusal, because "we could not read it" and "it was
   * approved" must never collapse into one answer.
   */
  async gate(gateId: string): Promise<{
    status: string;
    decision: string | null;
    decidedBy: string | null;
    /** On a variant gate, the variant an approval chose (`variants[].chosen`); null otherwise. */
    chosen: { id: string; label: string } | null;
    /**
     * A held approval's release time, as the board wrote it (charter 2026-11-09, an approval may wait
     * for its release time); null when nothing holds it. Checked as a time where it is said.
     */
    heldUntil: string | null;
    /** Who pulled a held approval back, when it was (a principal id, never said in a room); null otherwise. */
    pulledBack: { by: string } | null;
  } | null> {
    try {
      const res: unknown = await this.send("GET", `/v1/boards/${this.segment(this.boardId)}/gates/${encodeURIComponent(gateId)}`);
      const g = isRecord(res) ? res.gate : undefined;
      if (!isRecord(g) || typeof g.status !== "string") return null;
      return {
        status: g.status,
        decision: typeof g.decision === "string" ? g.decision : null,
        decidedBy: typeof g.decidedBy === "string" ? g.decidedBy : null,
        chosen: chosenVariantOf(g.variants),
        heldUntil: typeof g.heldUntil === "string" ? g.heldUntil : null,
        pulledBack: pulledBackOf(g.pulledBack),
      };
    } catch {
      return null;
    }
  }

  /**
   * Subscribe this agent to the board's push — `POST …/push-configs` (superpipeline#154).
   *
   * An upsert on (agent, url) board-side, so calling it again refreshes rather than duplicates.
   * `token` is the key superpipeline signs deliveries with, not this agent's credential.
   */
  async registerPushConfig(input: { url: string; token: string; events: string[] }): Promise<{ configId: string }> {
    return (await this.send("POST", `/v1/boards/${this.segment(this.boardId)}/push-configs`, input)) as { configId: string };
  }

  async pendingGates(): Promise<GatePendingItem[]> {
    const res: unknown = await this.send("GET", `/v1/boards/${this.segment(this.boardId)}/gates/pending`);
    // Each gate is checked by the sweep (`isGatePending`) before it is carried; only the list is read here.
    return isRecord(res) && Array.isArray(res.gates) ? (res.gates as GatePendingItem[]) : [];
  }

  /**
   * Every question the board is still waiting on a person to answer.
   *
   * The mirror of `pendingGates`, and the read half of the elicitation sweep. An
   * empty list and a board that could not be read are NOT the same thing — a throw
   * from `send` stays a throw, because absence from this list is what settles a room
   * card, and treating a failed read as "nothing pending" would close every open
   * question on the board.
   */
  async pendingElicitations(): Promise<ElicitationPendingItem[]> {
    const res: unknown = await this.send("GET", `/v1/boards/${this.segment(this.boardId)}/elicitations/pending`);
    // Each question is checked by the sweep before it is carried; only the list is read here.
    return isRecord(res) && Array.isArray(res.elicitations) ? (res.elicitations as ElicitationPendingItem[]) : [];
  }

  /**
   * Every manual delivery the board is still owed a live link for — the read half of the sweep
   * for `delivery.pending`. `unknown[]`: the sweep checks each with `isDeliveryPending` before it
   * carries anything, and a throw from `send` stays a throw, as for the two reads above.
   */
  async pendingDeliveries(): Promise<unknown[]> {
    const res = await this.send("GET", `/v1/boards/${this.segment(this.boardId)}/deliveries/pending`);
    if (typeof res === "object" && res !== null && "deliveries" in res && Array.isArray(res.deliveries)) {
      return res.deliveries;
    }
    return [];
  }

  /**
   * Every card the board says is waiting on a person for a reason other than a question or a
   * review — the read half of the sweep for `attention.pending`. `unknown[]`, checked with
   * `isAttentionPending`; a throw from `send` stays a throw, as for the reads above, because absence
   * from this list is what settles a room card.
   */
  async pendingAttention(): Promise<unknown[]> {
    const res = await this.send("GET", `/v1/boards/${this.segment(this.boardId)}/attention/pending`);
    if (typeof res === "object" && res !== null && "attention" in res && Array.isArray(res.attention)) {
      return res.attention;
    }
    return [];
  }

  /**
   * A card's machine checks, as the board reads them now — `GET …/cards/:cardId/checks` (charter
   * 2026-11-09, a gate may be decided by checks §7): the checks of the card's latest arrival at a
   * stage with checks, or null when it never reached one. `checks` stays `unknown[]`: the caller
   * re-checks each before it is carried. A throw from `send` stays a throw, so an unreadable board
   * is never read as "no checks".
   */
  async cardChecks(cardId: string): Promise<{ stageKey: string; status: string; checks: unknown[] } | null> {
    const res = await this.send("GET", `/v1/boards/${this.segment(this.boardId)}/cards/${encodeURIComponent(cardId)}/checks`);
    if (typeof res !== "object" || res === null || !("checks" in res)) return null;
    const view: unknown = res.checks;
    if (typeof view !== "object" || view === null) return null;
    const stageKey: unknown = Reflect.get(view, "stageKey");
    const status: unknown = Reflect.get(view, "status");
    const checks: unknown = Reflect.get(view, "checks");
    if (typeof stageKey !== "string" || typeof status !== "string" || !Array.isArray(checks)) return null;
    return { stageKey, status, checks };
  }

  private verb(lease: RunLease, action: string, extra: Record<string, unknown> = {}): Promise<unknown> {
    return this.send("POST", `/v1/boards/${this.segment(this.boardId)}/runs/${this.segment(lease.runId)}/${action}`, {
      leaseEpoch: lease.leaseEpoch,
      ...extra,
    });
  }

  heartbeat(lease: RunLease): Promise<unknown> {
    return this.verb(lease, "heartbeat");
  }

  /** Note the action is `activities`; superpipeline's RPC method is `postActivity`. */
  async activity(lease: RunLease, activity: BoardActivity): Promise<unknown> {
    const response = await this.verb(lease, "activities", { ...activity });
    // REST wraps the native postActivity result. Strict consumers validate the
    // inner receipt; absence must fail closed rather than accept another shape.
    if (activity.strictDecision) return isRecord(response) ? response.activity : undefined;
    return response;
  }

  /** Strict completion is explicit pass; recovery checks the original stored verdict. */
  completeVerified(lease: RunLease, handoff: unknown, beforeSend?: () => Promise<void>): Promise<unknown> {
    return this.send("POST", `/v1/boards/${this.segment(this.boardId)}/runs/${this.segment(lease.runId)}/complete`, {leaseEpoch:lease.leaseEpoch,outcome:"pass",handoff}, beforeSend);
  }

  complete(lease: RunLease, handoff?: unknown): Promise<unknown> {
    return this.verb(lease, "complete", handoff === undefined ? {} : { handoff });
  }

  /** Action name `submit`; superpipeline's RPC method is `submitForReview`. */
  submitForReview(lease: RunLease, output?: unknown): Promise<unknown> {
    return this.verb(lease, "submit", output === undefined ? {} : { output });
  }

  block(lease: RunLease, reason: string): Promise<unknown> {
    return this.verb(lease, "block", { reason });
  }

  fail(lease: RunLease, reason: string, beforeSend?: () => Promise<void>): Promise<unknown> {
    return this.send("POST", `/v1/boards/${this.segment(this.boardId)}/runs/${this.segment(lease.runId)}/fail`, {leaseEpoch:lease.leaseEpoch,reason}, beforeSend);
  }

  release(lease: RunLease): Promise<unknown> {
    return this.verb(lease, "release");
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A card as a claim or a run context carries it: agent-work.v1's CardView, its id and title checked. */
function isCard(v: unknown): v is ClaimedCard {
  return isRecord(v) && typeof v.id === "string" && typeof v.title === "string";
}

/**
 * A claim that handed out work (agent-work.v1 ClaimResult, "Claimed"): a run, its lease and its
 * card. Anything less is read as no work, as it always was.
 */
function isClaimed(v: unknown): v is { claimed: true; runId: string; leaseEpoch: number; card: ClaimedCard; stage?: RunStage; handoff?: unknown; lastFailure?: unknown } {
  return isRecord(v) && v.claimed === true && typeof v.runId === "string" && v.runId !== "" &&
    typeof v.leaseEpoch === "number" && isCard(v.card);
}

/** A claim's `lastFailure`, when it is one; anything else (null included) is none. */
function lastFailureOf(v: unknown): ClaimLastFailure | undefined {
  if (!isRecord(v)) return undefined;
  const { reason, agentId, stageKey, endedAt } = v;
  return typeof reason === "string" && typeof agentId === "string" && typeof stageKey === "string" && typeof endedAt === "string"
    ? { reason, agentId, stageKey, endedAt }
    : undefined;
}

/** agent-work.v1's RunContext, checked where every reader leans on it: its run and its card. */
function isRunContext(v: unknown): v is RunContext {
  return isRecord(v) && isRecord(v.run) && isCard(v.card);
}

/** A read's `pulledBack: { by, at, comment }`, kept to who; null when absent or not that shape. */
function pulledBackOf(v: unknown): { by: string } | null {
  if (typeof v !== "object" || v === null || !("by" in v)) return null;
  return typeof v.by === "string" && v.by !== "" ? { by: v.by } : null;
}

/**
 * The variant a variant gate's read marks `chosen` (charter 2026-11-09), or null when there is none
 * or the read is not a shape this hub can name it from. Only names it in a receipt.
 */
function chosenVariantOf(variants: unknown): { id: string; label: string } | null {
  if (!Array.isArray(variants)) return null;
  for (const v of variants) {
    if (typeof v !== "object" || v === null || !("chosen" in v) || v.chosen !== true) continue;
    if (!("id" in v) || !("label" in v)) continue;
    const { id, label } = v;
    if (typeof id === "string" && typeof label === "string" && label.trim() !== "") {
      return { id, label: label.replace(/\s+/g, " ").trim().slice(0, 80) };
    }
  }
  return null;
}
