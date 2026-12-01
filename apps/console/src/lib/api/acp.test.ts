/**
 * acp.test.ts
 *
 * Unit tests for the ACP session API client — REST helpers plus the thin
 * WebSocket wrapper over the hub's ACP session bridge.  Uses a mocked
 * globalThis.WebSocket (and a fetch spy) so no real network is touched.
 * Run: cd apps/console && pnpm test src/lib/api/acp.test.ts
 */

import { test, expect, vi, beforeEach, afterEach } from "vitest";
import type { AcpServerMsg, AcpSessionRow } from "@agentpod/contract";

// ─── Minimal WebSocket stub ───────────────────────────────────────────────────

class MockWebSocket {
  static instance: MockWebSocket | null = null;

  url: string;
  readyState: number = 0; // CONNECTING

  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;

  /** Payloads passed to ws.send(), as raw strings. */
  sent: string[] = [];

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instance = this;
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3; // CLOSED
    this.onclose?.(new CloseEvent("close"));
  }

  /** Test helper: simulate the server opening the connection. */
  open() {
    this.readyState = 1; // OPEN
    this.onopen?.(new Event("open"));
  }

  /** Test helper: simulate a JSON message from the server. */
  fireMessage(data: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }));
  }

  /** Test helper: simulate a raw (possibly non-JSON) frame from the server. */
  fireRaw(data: string) {
    this.onmessage?.(new MessageEvent("message", { data }));
  }

  /** Test helper: simulate a socket-level error (no accompanying close). */
  fireError() {
    this.onerror?.(new Event("error"));
  }
}

// ─── Setup / teardown ────────────────────────────────────────────────────────

beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  MockWebSocket.instance = null;
  // Seed localStorage so hubUrl() returns a deterministic host
  localStorage.setItem("agentpod.apiUrl", "http://hub.test:3001");
  // Install the stub
  (globalThis as unknown as Record<string, unknown>).WebSocket = MockWebSocket;
});

afterEach(() => {
  MockWebSocket.instance = null;
  localStorage.clear();
  vi.unstubAllGlobals();
});

// ─── Import under test ────────────────────────────────────────────────────────
// Imported after stubs so the module can read globalThis.WebSocket at call time
// (it doesn't capture it at import time).
import {
  createAcpSocket,
  createAcpSession,
  listAcpSessions,
  endAcpSession,
  getAcpSessionContext,
  readAcpSessionEvents,
} from "./acp";

// ─── Fixtures ────────────────────────────────────────────────────────────────

const sessionRow: AcpSessionRow = {
  id: "s1",
  stationId: "st1",
  userId: "u1",
  mode: "ask",
  status: "idle",
  endedReason: null,
  createdAt: "2026-08-09T00:00:00.000Z",
  lastEventAt: "2026-08-09T00:00:00.000Z",
};

// ─── WebSocket: URL derivation ───────────────────────────────────────────────

test("createAcpSocket opens ws:// URL derived from hubUrl()", () => {
  createAcpSocket("s1");

  expect(MockWebSocket.instance).toBeTruthy();
  expect(MockWebSocket.instance!.url).toBe("ws://hub.test:3001/api/acp/sessions/s1/ws");
});

test("https:// → wss:// in the ACP WebSocket URL", () => {
  localStorage.setItem("agentpod.apiUrl", "https://hub.prod:443");
  createAcpSocket("s2");

  expect(MockWebSocket.instance!.url).toBe("wss://hub.prod:443/api/acp/sessions/s2/ws");
});

test("a token rides the ACP socket URL as ?token=", () => {
  createAcpSocket("s_1", "at1");
  expect(MockWebSocket.instance!.url).toMatch(/\/api\/acp\/sessions\/s_1\/ws\?token=at1$/);
});

test("with a pending token the socket is usable at once: frames queue, isOpen is false, then it dials", async () => {
  let resolve!: (t: string | null) => void;
  const pending = new Promise<string | null>((r) => (resolve = r));
  const s = createAcpSocket("s_1", pending);
  s.send({ t: "subscribe", sinceSeq: 0 });
  expect(s.isOpen).toBe(false);
  expect(MockWebSocket.instance).toBeNull();
  resolve("at1");
  await pending;
  await Promise.resolve();
  const ws = MockWebSocket.instance!;
  expect(ws.url).toMatch(/\?token=at1$/);
  ws.open();
  expect(s.isOpen).toBe(true);
  expect(ws.sent.map((m) => JSON.parse(m).t)).toEqual(["subscribe"]);
});

test("an ACP socket closed before its token arrives never dials", async () => {
  let resolve!: (t: string | null) => void;
  const pending = new Promise<string | null>((r) => (resolve = r));
  const s = createAcpSocket("s_1", pending);
  s.close();
  resolve("at1");
  await pending;
  await Promise.resolve();
  expect(MockWebSocket.instance).toBeNull();
});

// ─── WebSocket: send ─────────────────────────────────────────────────────────

test("send(msg) after open sends the JSON-encoded client message", () => {
  const socket = createAcpSocket("s1");
  MockWebSocket.instance!.open();
  socket.send({ t: "prompt", text: "hello" });

  expect(MockWebSocket.instance!.sent).toHaveLength(1);
  expect(JSON.parse(MockWebSocket.instance!.sent[0])).toEqual({ t: "prompt", text: "hello" });
});

test("send(msg) before open is buffered and flushed in order on open", () => {
  const socket = createAcpSocket("s1");
  socket.send({ t: "subscribe", sinceSeq: 0 });
  socket.send({ t: "prompt", text: "hi" });

  expect(MockWebSocket.instance!.sent).toHaveLength(0); // not yet sent

  MockWebSocket.instance!.open();

  expect(MockWebSocket.instance!.sent).toHaveLength(2);
  expect(JSON.parse(MockWebSocket.instance!.sent[0])).toEqual({ t: "subscribe", sinceSeq: 0 });
  expect(JSON.parse(MockWebSocket.instance!.sent[1])).toEqual({ t: "prompt", text: "hi" });
});

test("isOpen tracks the underlying readyState without exposing internals", () => {
  const socket = createAcpSocket("s1");
  expect(socket.isOpen).toBe(false); // CONNECTING

  MockWebSocket.instance!.open();
  expect(socket.isOpen).toBe(true);

  // A socket the browser has noticed is gone (CLOSING/CLOSED) is not open —
  // callers use this to redial instead of writing into a dead socket.
  MockWebSocket.instance!.readyState = 2; // CLOSING
  expect(socket.isOpen).toBe(false);
  MockWebSocket.instance!.readyState = 3; // CLOSED
  expect(socket.isOpen).toBe(false);
});

// ─── WebSocket: onMessage ────────────────────────────────────────────────────

test("onMessage delivers parsed AcpServerMsg frames", () => {
  const socket = createAcpSocket("s1");
  const received: AcpServerMsg[] = [];
  socket.onMessage((msg) => received.push(msg));

  MockWebSocket.instance!.open();
  MockWebSocket.instance!.fireMessage({ t: "replay-done", lastSeq: 5 });
  MockWebSocket.instance!.fireMessage({ t: "session", session: sessionRow });

  expect(received).toEqual([
    { t: "replay-done", lastSeq: 5 },
    { t: "session", session: sessionRow },
  ]);
});

test("garbage frames (non-JSON, unknown variants) are dropped silently", () => {
  const socket = createAcpSocket("s1");
  const received: AcpServerMsg[] = [];
  socket.onMessage((msg) => received.push(msg));

  MockWebSocket.instance!.open();
  MockWebSocket.instance!.fireRaw("not json {");
  MockWebSocket.instance!.fireMessage({ t: "future-variant", stuff: true });
  MockWebSocket.instance!.fireMessage({ nonsense: 1 });
  MockWebSocket.instance!.fireMessage({ t: "replay-done", lastSeq: 3 });

  expect(received).toEqual([{ t: "replay-done", lastSeq: 3 }]);
});

// ─── WebSocket: onClose ──────────────────────────────────────────────────────

test("an unprompted clean close fires onClose('closed')", () => {
  const socket = createAcpSocket("s1");
  const reasons: string[] = [];
  socket.onClose((reason) => reasons.push(reason));

  MockWebSocket.instance!.open();
  // Server/network drops the socket without the client having called close().
  MockWebSocket.instance!.onclose?.(new CloseEvent("close"));

  expect(reasons).toEqual(["closed"]);
});

test("socket error fires onClose('error') exactly once", () => {
  const socket = createAcpSocket("s1");
  const reasons: string[] = [];
  socket.onClose((reason) => reasons.push(reason));

  MockWebSocket.instance!.open();
  MockWebSocket.instance!.fireError();
  // Errors are typically followed by a close event — must not double-fire.
  MockWebSocket.instance!.onclose?.(new CloseEvent("close"));

  expect(reasons).toEqual(["error"]);
});

test("close() then the resulting socket close does not fire onClose", () => {
  const socket = createAcpSocket("s1");
  const reasons: string[] = [];
  socket.onClose((reason) => reasons.push(reason));

  MockWebSocket.instance!.open();
  socket.close(); // mock synchronously invokes ws.onclose, as a real close would (async)

  expect(reasons).toEqual([]);
  expect(MockWebSocket.instance!.readyState).toBe(3); // CLOSED
});

// ─── REST helpers ────────────────────────────────────────────────────────────

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("createAcpSession POSTs {mode} to /api/stations/:id/acp/sessions", async () => {
  const fetchSpy = vi.fn().mockResolvedValue(jsonResponse(sessionRow, 201));
  vi.stubGlobal("fetch", fetchSpy);

  const row = await createAcpSession("st1", "ask");

  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const [url, init] = fetchSpy.mock.calls[0];
  expect(url).toBe("http://hub.test:3001/api/stations/st1/acp/sessions");
  expect(init.method).toBe("POST");
  expect(JSON.parse(init.body)).toEqual({ mode: "ask" });
  expect(row).toEqual(sessionRow);
});

test("listAcpSessions GETs /api/stations/:id/acp/sessions", async () => {
  const fetchSpy = vi.fn().mockResolvedValue(jsonResponse([sessionRow]));
  vi.stubGlobal("fetch", fetchSpy);

  const rows = await listAcpSessions("st1");

  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const [url, init] = fetchSpy.mock.calls[0];
  expect(url).toBe("http://hub.test:3001/api/stations/st1/acp/sessions");
  expect(init?.method ?? "GET").toBe("GET");
  expect(rows).toEqual([sessionRow]);
});

test("listAcpSessions passes limit + the compound cursor through as query params", async () => {
  // The history surface pages with a compound cursor (lastEventAt + id), so the
  // timestamp MUST be url-encoded — a raw ISO string carries colons the hub
  // would have to guess at — and `beforeId` must go with it, or a group of tied
  // timestamps straddling a page boundary drops rows from history for good.
  const fetchSpy = vi.fn().mockResolvedValue(jsonResponse([sessionRow]));
  vi.stubGlobal("fetch", fetchSpy);

  await listAcpSessions("st1", {
    limit: 20,
    before: "2026-08-09T00:00:00.000Z",
    beforeId: "s1",
  });

  const [url] = fetchSpy.mock.calls[0];
  expect(url).toBe(
    "http://hub.test:3001/api/stations/st1/acp/sessions?limit=20&before=2026-08-09T00%3A00%3A00.000Z&beforeId=s1",
  );
});

test("listAcpSessions with no cursor GETs the bare path (hub's own default page)", async () => {
  const fetchSpy = vi.fn().mockResolvedValue(jsonResponse([sessionRow]));
  vi.stubGlobal("fetch", fetchSpy);

  await listAcpSessions("st1", {});

  expect(fetchSpy.mock.calls[0][0]).toBe("http://hub.test:3001/api/stations/st1/acp/sessions");
});

test("endAcpSession DELETEs /api/acp/sessions/:sessionId and resolves on 204", async () => {
  const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchSpy);

  await expect(endAcpSession("s9")).resolves.toBeUndefined();

  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const [url, init] = fetchSpy.mock.calls[0];
  expect(url).toBe("http://hub.test:3001/api/acp/sessions/s9");
  expect(init.method).toBe("DELETE");
});


test("createAcpSession sends an explicit managed station tools request", async()=>{
  const fetchSpy=vi.fn().mockResolvedValue(jsonResponse(sessionRow,201));vi.stubGlobal("fetch",fetchSpy);
  await createAcpSession("st1","ask",{mcpProxy:true});
  expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toEqual({mode:"ask",mcpProxy:true});
});


// ─── A session's own page ─────────────────────────────────────────────────────

const storedEvent = (seq: number) => ({ sessionId: "s1", seq, type: "state", payload: {}, createdAt: "2026-12-01T00:00:00.000Z" });

test("getAcpSessionContext GETs /api/acp/sessions/:id with the id path-encoded", async () => {
  const body = { session: sessionRow, station: null, node: null };
  const fetchSpy = vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse(body));
  vi.stubGlobal("fetch", fetchSpy);

  await expect(getAcpSessionContext("s1")).resolves.toEqual(body);
  expect(fetchSpy.mock.calls[0][0]).toBe("http://hub.test:3001/api/acp/sessions/s1");

  // The id comes from the address bar (a link out of a chat room): it must stay one path segment.
  await getAcpSessionContext("../stations/x?y=1");
  expect(fetchSpy.mock.calls[1][0]).toBe("http://hub.test:3001/api/acp/sessions/..%2Fstations%2Fx%3Fy%3D1");
});

test("getAcpSessionContext surfaces the hub's 404 as an ApiError with that status", async () => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ error: "not_found" }, 404)));
  await expect(getAcpSessionContext("s1")).rejects.toMatchObject({ status: 404 });
});

test("readAcpSessionEvents follows nextAfter until the hub says there is no more", async () => {
  const ev = storedEvent;
  const fetchSpy = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(jsonResponse({ sessionId: "s1", events: [ev(1), ev(2)], nextAfter: 2 }))
    .mockResolvedValueOnce(jsonResponse({ sessionId: "s1", events: [ev(3)], nextAfter: null }));
  vi.stubGlobal("fetch", fetchSpy);

  const events = await readAcpSessionEvents("s1");
  expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
  expect(fetchSpy.mock.calls.map((c) => c[0])).toEqual([
    "http://hub.test:3001/api/acp/sessions/s1/events?after=0",
    "http://hub.test:3001/api/acp/sessions/s1/events?after=2",
  ]);
});

test("readAcpSessionEvents stops on a cursor that does not move forward", async () => {
  const fetchSpy = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => jsonResponse({ sessionId: "s1", events: [storedEvent(1)], nextAfter: 0 }));
  vi.stubGlobal("fetch", fetchSpy);

  await expect(readAcpSessionEvents("s1")).rejects.toThrow("Couldn't read the whole transcript.");
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});
