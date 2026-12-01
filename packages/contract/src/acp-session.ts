import { z } from "zod";

// ─── ACP session ────────────────────────────────────────────────────────────

/**
 * How much a station's agent is asked before it acts — **on edits**.
 *
 * Not on execution, though the names suggest otherwise. The hub's policy parks any non-edit
 * permission request for a human, correctly; but across every ACP session this fleet has run,
 * 254 tool calls of kind `execute` produced zero permission requests, while all 27 requests ever
 * seen were edits. The harness chooses what to ask about and none of them ask before running a
 * command — hermes keeps its three modes in `_MODE_TO_EDIT_APPROVAL_POLICY`, all of them edit
 * policies.
 *
 * So: an agent in any of these modes can run commands unasked. See agentpod#637.
 */
export const AcpSessionMode = z.enum(["ask", "accept-edits", "full-auto"]);
export type AcpSessionMode = z.infer<typeof AcpSessionMode>;

/** Session intent only: the node's explicit station assignment and private
 * daemon profile remain the authority for every offered managed tool. */
export const CreateAcpSessionBody = z.object({
  mode: AcpSessionMode,
  mcpProxy: z.boolean().optional(),
});
export type CreateAcpSessionBody = z.infer<typeof CreateAcpSessionBody>;


export const AcpSessionStatus = z.enum(["starting", "idle", "working", "waiting", "ended"]);
export type AcpSessionStatus = z.infer<typeof AcpSessionStatus>;

/**
 * An MCP server handed to the harness when its session opens.
 *
 * ACP's `session/new` carries `mcpServers`, and this is that entry, HTTP only:
 * the alternative — an MCP config file written onto the station — would leave a
 * credential on disk, outliving the session it was minted for, for every future
 * session on that machine to reach.
 *
 * **The headers are a credential.** Nothing in AgentPod logs, persists or
 * echoes an entry: it is built at dispatch, handed to `session/new`, and
 * forgotten. It is deliberately NOT part of `AcpSessionRow`, which is what the
 * console reads.
 *
 * `type` is ACP's own discriminator and the only value AgentPod sends is
 * `http`. The stdio form exists in ACP and is not offered here, because a
 * station-local command is a second way to run code on the station and the
 * board cannot vouch for one.
 */
export const AcpMcpServer = z.object({
  type: z.literal("http"),
  /** The harness names its tools after this: `superpipeline` → `superpipeline_complete`. */
  name: z.string().min(1),
  url: z.string().url(),
  headers: z.array(z.object({ name: z.string().min(1), value: z.string() })).default([]),
});
export type AcpMcpServer = z.infer<typeof AcpMcpServer>;

export const AcpSessionRow = z.object({
  id: z.string(), stationId: z.string(), userId: z.string(),
  mode: AcpSessionMode, status: AcpSessionStatus,
  endedReason: z.string().nullable(),
  createdAt: z.string(), lastEventAt: z.string(),
  // Slice 4c (history). Both optional so hub and console can deploy
  // independently: a console built before this slice still parses new rows,
  // and a new console tolerates rows from an older hub.
  title: z.string().nullable().optional(),   // first prompt, truncated; null until the first prompt
  lastSeq: z.number().int().optional(),      // highest event seq persisted for the session
  execution: z.object({ state: z.enum(['active','revocation_pending','revoked']), sessionId: z.string().nullable(), stopConfirmed: z.boolean(), promptReceipts: z.literal(1).optional() }).optional(),
  // Salaam session lifecycle (2026-10-23). All optional, so either side can deploy first.
  /** Why the hub ended it, when it was not the owner: no activity (`idle`) or a workspace admin. */
  endedCause: z.enum(["idle", "admin"]).nullable().optional(),
  /** The ended session this one resumed (same conversation, fresh execution authority). */
  resumedFrom: z.string().nullable().optional(),
  /** The session that resumed this one, once it has been. */
  resumedAs: z.string().nullable().optional(),
  /** The caller may resume it: theirs, ended, an interactive Salaam session, not yet resumed. */
  resumable: z.boolean().optional(),
  /** Whose session it is. Sent on the workspace-wide list a workspace admin reads. */
  owner: z.object({ name: z.string(), you: z.boolean() }).optional(),
});

/** POST /api/acp/sessions/:id/resume. The mode defaults to the resumed session's. */
export const ResumeAcpSessionBody = z.object({ mode: AcpSessionMode.optional() });
export type ResumeAcpSessionBody = z.infer<typeof ResumeAcpSessionBody>;

/**
 * The refusal when a Salaam station already has its one live execution (424, code `station_busy`).
 * A station runs one person's authority at a time; this says whose, and since when.
 */
export const StationBusyHolder = z.object({
  /** Display name ("You" for the caller's own session, with `you` set). */
  name: z.string(),
  you: z.boolean(),
  /** When the holding session started (ISO). */
  since: z.string(),
  /** `active`: in a session. `stopping`: its stop is not yet confirmed. */
  state: z.enum(["active", "stopping"]),
  /** Only for the caller's own session, so the console can open it. */
  sessionId: z.string().optional(),
});
export type StationBusyHolder = z.infer<typeof StationBusyHolder>;
export type AcpSessionRow = z.infer<typeof AcpSessionRow>;

// ─── ACP transcript event ───────────────────────────────────────────────────

// Append-only transcript event. `payload` is intentionally loose (z.unknown()):
// it carries the SDK's sessionUpdate/permission payloads verbatim; the console
// renders known shapes and ignores the rest. `seq` is a per-session monotonic
// integer assigned by the hub.
export const AcpEventType = z.enum([
  "user-prompt", "agent-update", "permission-request", "permission-answer", "state", "error",
]);
export type AcpEventType = z.infer<typeof AcpEventType>;

export const AcpEvent = z.object({
  sessionId: z.string(), seq: z.number().int(), type: AcpEventType,
  payload: z.unknown(), createdAt: z.string(),
});
export type AcpEvent = z.infer<typeof AcpEvent>;

// ─── A session's own page in the console ────────────────────────────────────

// The console's addressable session (`/sessions/<id>`) and its transcript
// (`/sessions/<id>/transcript`). The address carries only the session id, so the
// hub resolves the rest after sign-in, and only for the session's owner: anyone
// else, an unknown id and a malformed one all get the same 404.

/** GET /api/acp/sessions/:sessionId — one of the caller's own sessions, in its station's context. */
export const AcpSessionContext = z.object({
  session: AcpSessionRow,
  /** Null when the station has since been removed: the transcript outlives it. */
  station: z
    .object({
      id: z.string(),
      name: z.string(),
      harness: z.string(),
      nodeId: z.string(),
      capabilities: z.array(z.string()),
    })
    .nullable(),
  /** Null with the station, or when its node is gone. */
  node: z.object({ id: z.string(), name: z.string() }).nullable(),
});
export type AcpSessionContext = z.infer<typeof AcpSessionContext>;

/**
 * GET /api/acp/sessions/:sessionId/events?after=&limit= — one page of a session's stored
 * events, in seq order, the same events its socket replays.
 */
export const AcpSessionEventsPage = z.object({
  sessionId: z.string(),
  events: z.array(AcpEvent),
  /** Pass as `after` for the next page; null when this page reached the end. */
  nextAfter: z.number().int().nullable(),
});
export type AcpSessionEventsPage = z.infer<typeof AcpSessionEventsPage>;

// ─── Turn error ─────────────────────────────────────────────────────────────

// What went wrong in a turn, in one shape whichever harness failed. The six
// harnesses fail six ways over ACP (a rejection with the text in `message`, in
// `data`, as an ordinary answer, or not at all), so the hub reduces all of them
// to this. See docs/superpowers/specs/2026-09-25-harness-error-standard-design.md.
export const TurnErrorKind = z.enum([
  "quota", "rate_limit", "auth", "bad_request", "context_exhausted", "timeout",
  "provider_unavailable", "refusal", "max_tokens", "cancelled", "node_offline",
  "harness_exited",
  /**
   * The harness is running but lost whatever it talks THROUGH, so a turn was
   * rejected with nothing in it.
   *
   * Distinct from `harness_exited` (the process is alive) and from `node_offline`
   * (the node is fine and answering). Seen first on 2026-10-03: an OpenClaw agent
   * restarted the gateway hosting its own session, the bridge stayed up with a dead
   * socket, and every prompt came back as a bare JSON-RPC "Internal error".
   *
   * Retryable, and that is the point of having it: the conversation is on disk and
   * the next prompt works once the transport is back.
   */
  "harness_disconnected",
  "unknown",
]);
export type TurnErrorKind = z.infer<typeof TurnErrorKind>;

export const TurnErrorSource = z.enum(["acp-rejection", "acp-stop-reason", "session-state", "hub", "plugin"]);
export type TurnErrorSource = z.infer<typeof TurnErrorSource>;

export const TurnErrorAttempt = z.object({
  provider: z.string(), model: z.string(), kind: TurnErrorKind, message: z.string(),
  providerErrorType: z.string().optional(),
  httpStatus: z.number().int().min(100).max(599).optional(),
});
export type TurnErrorAttempt = z.infer<typeof TurnErrorAttempt>;

export const TurnError = z.object({
  /** The provider's or harness's own words. Never summarised. */
  message: z.string(),
  /** Local execution correlation; distinct from the Hub chat/session identity. */
  failureCode: z.string().optional(),
  logicalRequestId: z.string().uuid().optional(),
  attemptId: z.string().uuid().optional(),
  localSessionId: z.string().uuid().optional(),
  kind: TurnErrorKind,
  harness: z.string(),
  provider: z.string().optional(),
  model: z.string().optional(),
  /**
   * The provider's own name for the failure, from its response body
   * (Anthropic's `invalid_request_error`, opencode-go's `MissingSessionID`).
   * Classified before any words are read; not shown to the reader.
   */
  providerErrorType: z.string().optional(),
  /** The provider's HTTP status, when the harness saw one. */
  httpStatus: z.number().int().min(100).max(599).optional(),
  /** Each model the harness tried, in order, when it fell back. */
  attempts: z.array(TurnErrorAttempt).optional(),
  /** Whether sending the same message again could work. Absent when unknown. */
  retryable: z.boolean().optional(),
  source: TurnErrorSource,
});
export type TurnError = z.infer<typeof TurnError>;

// The payload of an `error` event. `message` is the one field every reader has
// always used, so it stays required at the top level; the rest of TurnError is
// additive, and absent on events written before it existed.
export const TurnErrorPayload = TurnError.partial().extend({ message: z.string() });
export type TurnErrorPayload = z.infer<typeof TurnErrorPayload>;

// ─── ACP session WS protocol ─────────────────────────────────────────────────

// Console → hub over the session WS:
export const AcpClientMsg = z.discriminatedUnion("t", [
  z.object({ t: z.literal("subscribe"), sinceSeq: z.number().int().nonnegative() }),
  z.object({ t: z.literal("prompt"), text: z.string().min(1), requestId: z.string().uuid().optional() }),
  z.object({ t: z.literal("cancel") }),
  z.object({ t: z.literal("permission-answer"), requestSeq: z.number().int(), optionId: z.string() }),
  z.object({ t: z.literal("set-mode"), mode: AcpSessionMode }),
]);
export type AcpClientMsg = z.infer<typeof AcpClientMsg>;

// Hub → console:
export const AcpServerMsg = z.discriminatedUnion("t", [
  z.object({ t: z.literal("event"), event: AcpEvent }),
  z.object({ t: z.literal("replay-done"), lastSeq: z.number().int() }),
  z.object({ t: z.literal("session"), session: AcpSessionRow }),
  z.object({ t: z.literal("bye"), reason: z.string() }),
  z.object({ t: z.literal("prompt-receipt"), receipt: z.lazy(() => SalaamPromptReceipt) }),
]);
export type AcpServerMsg = z.infer<typeof AcpServerMsg>;

/** A logical Salaam prompt receipt, independent of socket/JSON-RPC request ids. */
export const SalaamPromptReceipt = z.object({
  requestId: z.string().uuid(),
  sessionId: z.string(),
  state: z.enum([
    "prepared",
    "dispatched",
    "accepted",
    "completed",
    "interrupted",
    "unknown",
  ]),
  attemptId: z.string().uuid().nullable(),
});
export type SalaamPromptReceipt = z.infer<typeof SalaamPromptReceipt>;

/** Versioned affordance negotiation; these flags grant no execution authority. */
export const SalaamAcpFeatures = z
  .object({ promptReceipts: z.literal(1), updateIds: z.literal(1) })
  .strict();
