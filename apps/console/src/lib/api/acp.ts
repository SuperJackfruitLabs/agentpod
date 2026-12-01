/**
 * acp.ts
 *
 * Thin client for the hub's ACP session API.
 *
 * REST (via client.ts `http`):
 *   POST   /api/stations/:id/acp/sessions {mode}          → 201 AcpSessionRow
 *   GET    /api/stations/:id/acp/sessions[?limit&before]  → AcpSessionRow[]
 *   DELETE /api/acp/sessions/:sessionId                   → 204
 *   POST   /api/acp/sessions/:sessionId/resume {mode?}    → 201 AcpSessionRow
 *   GET    /api/acp/sessions/:sessionId                   → AcpSessionContext (owner only, else 404)
 *   GET    /api/acp/sessions/:sessionId/events?after=     → AcpSessionEventsPage (owner only, else 404)
 *
 * WS (mirrors terminal.ts):
 *   /api/acp/sessions/:sessionId/ws speaking AcpClientMsg / AcpServerMsg
 *   from @agentpod/contract. Inbound frames are validated with
 *   AcpServerMsg.safeParse; frames that fail to parse are dropped silently
 *   (forward compat — a newer hub may add variants).
 */

import { AcpServerMsg as AcpServerMsgSchema } from "@agentpod/contract";
import type {
  AcpEvent,
  AcpSessionContext,
  AcpSessionEventsPage,
  AcpSessionMode,
  CreateAcpSessionBody,
} from "@agentpod/contract";
import type {
  AcpClientMsg as ContractAcpClientMsg,
  AcpServerMsg as ContractAcpServerMsg,
  AcpSessionRow as ContractAcpSessionRow,
} from "@agentpod/contract";
import { http, withToken } from "./client";

export type AcpSessionRow = ContractAcpSessionRow;
export type AcpServerMsg = ContractAcpServerMsg;
export type AcpClientMsg = ContractAcpClientMsg;

/** Resolves the hub base URL the same way client.ts does. */
function hubUrl(): string {
  const stored =
    typeof window !== "undefined" ? window.localStorage.getItem("agentpod.apiUrl") : null;
  return stored ?? (import.meta.env?.PUBLIC_HUB_URL as string | undefined) ?? "http://localhost:3001";
}

// ─── REST helpers ─────────────────────────────────────────────────────────────

export const createAcpSession = (stationId: string, mode: AcpSessionMode, tools?: Pick<CreateAcpSessionBody, "mcpProxy">) =>
  http<AcpSessionRow>(`/api/stations/${stationId}/acp/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode, ...tools }),
  });

/**
 * The station's sessions, newest ACTIVITY first (hub SQL order — never
 * re-sorted by callers).
 *
 * Paging options exist for the history surface, which lists sessions a station
 * accumulated over weeks: `limit` (hub default 20, clamped to 100) and a
 * COMPOUND cursor, `before` (a `lastEventAt` ISO string) plus `beforeId` — the
 * hub reads them as `lastEventAt < before OR (lastEventAt = before AND id <
 * beforeId)`. Both come from the LAST row of the page just received, and both
 * must be sent: `lastEventAt` is only millisecond-resolution, so a page boundary
 * landing inside a group of tied timestamps drops the tied rows that missed the
 * earlier page out of every later page too — they vanish from history rather
 * than merely repeating. `before` alone still works (the hub falls back to a
 * strict `<`); it is just lossy.
 *
 * Omitting all three leaves the page size to the hub, which is what the
 * switcher wants.
 */
export const listAcpSessions = (
  stationId: string,
  opts: { limit?: number; before?: string; beforeId?: string; scope?: "workspace" } = {},
) => {
  const params = new URLSearchParams();
  // `workspace`: a workspace owner/admin also gets other people's sessions, each naming its owner.
  if (opts.scope !== undefined) params.set("scope", opts.scope);
  if (opts.limit !== undefined) params.set("limit", String(opts.limit));
  // The cursor is an ISO timestamp — colons and '+' MUST be encoded, which is
  // exactly what URLSearchParams does (hand-built query strings have shipped
  // half-parsed cursors before).
  if (opts.before !== undefined) params.set("before", opts.before);
  if (opts.beforeId !== undefined) params.set("beforeId", opts.beforeId);
  const query = params.toString();
  return http<AcpSessionRow[]>(
    `/api/stations/${stationId}/acp/sessions${query ? `?${query}` : ""}`,
  );
};

export const endAcpSession = (sessionId: string) =>
  http<void>(`/api/acp/sessions/${sessionId}`, { method: "DELETE" });

/**
 * Carry an ended session on: same conversation, a NEW session row running on the caller's own,
 * fresh authority. Only the owner can (the hub answers 404 for anyone else's).
 */
export const resumeAcpSession = (sessionId: string, mode?: AcpSessionMode) =>
  http<AcpSessionRow>(`/api/acp/sessions/${sessionId}/resume`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(mode ? { mode } : {}),
  });

// ─── A session's own page (/sessions/[id]) ────────────────────────────────────

/**
 * One of the caller's own sessions, with its station and node. The hub answers 404 for anyone
 * else's session, an unknown id and a malformed one alike (an `ApiError` with `status: 404`).
 *
 * The id comes from the address bar — a link out of a chat room — so it is encoded as ONE path
 * segment: `..` or a `/` in it must not walk to a different route on the hub.
 */
export const getAcpSessionContext = (sessionId: string) =>
  http<AcpSessionContext>(`/api/acp/sessions/${encodeURIComponent(sessionId)}`);

/**
 * Every stored event of one of the caller's own sessions, in seq order — the same events its
 * socket replays — read a page at a time until the hub says there is no more.
 */
export async function readAcpSessionEvents(sessionId: string): Promise<AcpEvent[]> {
  const path = `/api/acp/sessions/${encodeURIComponent(sessionId)}/events`;
  const events: AcpEvent[] = [];
  let after = 0;
  for (;;) {
    const page = await http<AcpSessionEventsPage>(`${path}?after=${after}`);
    events.push(...page.events);
    if (page.nextAfter === null) return events;
    // A cursor that does not move would loop forever; that is a hub bug, not more pages.
    if (page.nextAfter <= after) throw new Error("Couldn't read the whole transcript.");
    after = page.nextAfter;
  }
}

// ─── WebSocket client ─────────────────────────────────────────────────────────

/** Reason the ACP session connection ended, passed to an `onClose` callback. */
export type AcpCloseReason = "error" | "closed";

export interface AcpSocket {
  /**
   * True only while the underlying WebSocket is OPEN (readyState 1).
   *
   * A caller that expects a RESPONSE to its frame must check this: a
   * CONNECTING socket buffers (fine — the queue flushes on open), but a
   * CLOSING/CLOSED one silently swallows the frame forever, and `onClose`
   * doesn't always arrive to say so (a slept laptop can leave a tab holding a
   * socket the browser calls open until the next write actually fails). Treat
   * "not open" as "no socket" and redial.
   */
  readonly isOpen: boolean;
  /** Send a client message to the hub. Buffered if the socket isn't open yet. */
  send(msg: AcpClientMsg): void;
  /** Register a callback that fires for every parsed server message. */
  onMessage(cb: (msg: AcpServerMsg) => void): void;
  /**
   * Register a callback that fires exactly once when the connection ends —
   * unless it ended because the caller itself called `close()`, in which
   * case no callback fires (the caller already knows). Last registration
   * wins. Reasons: "error" (socket error), "closed" (an unprompted clean
   * close, e.g. network drop).
   */
  onClose(cb: (reason: AcpCloseReason) => void): void;
  /** Close the WebSocket connection. Never fires onClose. */
  close(): void;
}

/**
 * Open a session's socket.
 *
 * `token` is the console's plane token, sent as `?token=` (a browser WebSocket cannot carry an
 * Authorization header). Pass `socketToken()` from client.ts: `null` in legacy mode (dialled at
 * once on the cookie, as always), or a promise under the plane — the socket object is returned at
 * once so callers can `send` immediately (frames queue, `isOpen` is false), and it dials when the
 * fresh token arrives. Closed before then, it never dials.
 */
export function createAcpSocket(
  sessionId: string,
  token: string | null | Promise<string | null> = null,
): AcpSocket {
  const baseUrl = `${hubUrl().replace(/^http/, "ws")}/api/acp/sessions/${sessionId}/ws`;
  let ws: WebSocket | null = null;

  let messageCallback: ((msg: AcpServerMsg) => void) | null = null;
  let closeCallback: ((reason: AcpCloseReason) => void) | null = null;

  /** True once `close()` has been called by the caller — suppresses onClose. */
  let manualClose = false;
  /** True once onClose has fired, so it never fires a second time. */
  let closeFired = false;

  /** Messages queued while the socket is still in CONNECTING state. */
  const sendQueue: string[] = [];

  function emitClose(reason: AcpCloseReason) {
    if (closeFired || manualClose) return;
    closeFired = true;
    closeCallback?.(reason);
  }

  function dial(t: string | null) {
    const socket = new WebSocket(withToken(baseUrl, t));
    ws = socket;

    socket.onopen = () => {
      // Flush any messages that were sent before the socket opened
      for (const payload of sendQueue) {
        socket.send(payload);
      }
      sendQueue.length = 0;
    };

    socket.onmessage = (event: MessageEvent) => {
      let raw: unknown;
      try {
        raw = JSON.parse(event.data as string);
      } catch {
        return;
      }
      const parsed = AcpServerMsgSchema.safeParse(raw);
      if (!parsed.success) return;
      messageCallback?.(parsed.data);
    };

    socket.onerror = () => {
      emitClose("error");
    };

    socket.onclose = () => {
      // Any close not already accounted for above (server/network drop) is a
      // "closed" event, unless it was the direct result of us calling close().
      emitClose("closed");
    };
  }

  if (token instanceof Promise) {
    void token
      .catch(() => null)
      .then((t) => {
        if (!manualClose) dial(t);
      });
  } else {
    dial(token);
  }

  return {
    // 1 = WebSocket.OPEN; literal so the mock in tests needs no statics.
    get isOpen() {
      return ws !== null && ws.readyState === 1;
    },

    send(msg) {
      const payload = JSON.stringify(msg);
      // 1 = WebSocket.OPEN; use literal so the mock in tests doesn't need the static
      if (ws && ws.readyState === 1) {
        ws.send(payload);
      } else {
        sendQueue.push(payload);
      }
    },

    onMessage(cb) {
      messageCallback = cb;
    },

    onClose(cb) {
      closeCallback = cb;
    },

    close() {
      manualClose = true;
      ws?.close();
    },
  };
}
