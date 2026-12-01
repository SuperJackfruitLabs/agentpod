/**
 * Route tests: a session's own page in the console (`/sessions/<id>`, `/sessions/<id>/transcript`).
 *
 *   GET /api/acp/sessions/:sessionId          → the session in its station's context
 *   GET /api/acp/sessions/:sessionId/events   → its stored events, one page at a time
 *
 * The rule under test: a session and its transcript are their OWNER's, in the workspace the
 * request acts in. Nobody else sees them, a workspace admin included (the console's history dialog
 * shows an admin other people's rows, but those never attach: a transcript stays its owner's).
 * Anyone else, an unknown id and a malformed one get the same 404, so an id can't be probed.
 *
 * Uses the local Docker test-postgres (localhost:5434).
 */
process.env.DATABASE_URL =
  process.env.DATABASE_URL || "postgres://agentpod:agentpod-dev-password@localhost:5434/agentpod";
process.env.NODE_ENV = "test";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { AcpSessionContext, AcpSessionEventsPage } from "@agentpod/contract";

import { ensurePgMigrations } from "../../tests/helpers/pg-migrations";
import { db, rawSql } from "../db/drizzle";
import { acpEvents, acpSessions } from "../db/schema/acp";
import { nodes } from "../db/schema/nodes";
import { stations } from "../db/schema/stations";
import { BOOTSTRAP_TENANT_ID } from "../db/schema/tenants";
import { tenantForOrg } from "../auth/org-plane/tenant";
import type { AuthUser } from "../auth/middleware";
import { acpSessionViewRoutes } from "./acp-session-view";

const RUN = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
const OWNER = `test-session-view-owner-${RUN}`;
const OTHER = `test-session-view-other-${RUN}`;
const NODE = `node_${RUN}sv`;
const STATION = `station_${crypto.randomUUID()}`;
const GONE_STATION = `station_${crypto.randomUUID()}`; // never inserted: removed since
const SESSION = `acps_${crypto.randomUUID()}`;
const ORPHAN = `acps_${crypto.randomUUID()}`; // its station was removed
const SIBLING = `acps_${crypto.randomUUID()}`; // same owner, same station: its events must not leak
const OTHERS = `acps_${crypto.randomUUID()}`; // another member's, same station
const LONG = `acps_${crypto.randomUUID()}`; // more events than the largest page
const ODD = `acps_${crypto.randomUUID()}`; // carries an event type this contract does not know
const ACROSS = `acps_${crypto.randomUUID()}`; // names a station that is another workspace's
const FOREIGN_NODE = `node_${RUN}fx`;
const FOREIGN_STATION = `station_${crypto.randomUUID()}`;

let foreignTenant = "";

/**
 * Who is asking. `X-Test-User` picks the principal, `X-Test-Tenant` the workspace the token acts in,
 * `X-Test-Role` its role there; none of them means the owner, as a member, in the bootstrap tenant.
 */
const app = new Hono()
  .use("/api/*", async (c, next) => {
    const id = c.req.header("X-Test-User") ?? OWNER;
    c.set("user", {
      id,
      tenantId: c.req.header("X-Test-Tenant") ?? BOOTSTRAP_TENANT_ID,
      authType: "org_plane",
      ...(c.req.header("X-Test-Role") === "admin" ? { workspaceRole: "admin" as const } : {}),
    } satisfies AuthUser);
    await next();
  })
  .route("/api", acpSessionViewRoutes);

const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers });
const ctx = (id: string) => `/api/acp/sessions/${id}`;
const events = (id: string, q = "") => `/api/acp/sessions/${id}/events${q}`;

const EVENTS: Array<[string, Record<string, unknown>]> = [
  ["state", { status: "idle" }],
  ["user-prompt", { text: "Tidy the README" }],
  ["state", { status: "working" }],
  ["agent-update", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "On it." } }],
  ["permission-request", { toolCall: { toolCallId: "t1", title: "edit README.md" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] }],
];

beforeAll(async () => {
  await ensurePgMigrations();
  const t = await tenantForOrg({ org: "org_99999999999999999998", ent: ["agentpod"] });
  if (!t.ok) throw new Error("tenant resolution refused");
  foreignTenant = t.tenantId;

  await db.insert(nodes).values({
    id: NODE, userId: OWNER, tenantId: BOOTSTRAP_TENANT_ID, name: "Test node", hostname: "test-node",
    os: "linux", arch: "arm64", secretHash: "x",
  });
  await db.insert(stations).values({
    id: STATION, userId: OWNER, tenantId: BOOTSTRAP_TENANT_ID, nodeId: NODE, harness: "claude-code",
    stationKey: `claude-code:${RUN}`, kind: "leaf", displayName: "Docs agent", capabilities: ["acp", "logs"],
  });
  const now = new Date("2026-12-01T10:00:00.000Z");
  const later = new Date("2026-12-01T10:05:00.000Z");
  const row = { tenantId: BOOTSTRAP_TENANT_ID, mode: "ask", lastSeq: 0, createdAt: now, lastEventAt: later };
  await db.insert(acpSessions).values([
    { ...row, id: SESSION, stationId: STATION, userId: OWNER, status: "waiting", title: "Tidy the README", lastSeq: EVENTS.length },
    { ...row, id: ORPHAN, stationId: GONE_STATION, userId: OWNER, status: "ended", endedReason: "Station removed." },
    { ...row, id: SIBLING, stationId: STATION, userId: OWNER, status: "idle" },
    { ...row, id: OTHERS, stationId: STATION, userId: OTHER, status: "idle" },
    { ...row, id: LONG, stationId: STATION, userId: OWNER, status: "idle" },
    { ...row, id: ODD, stationId: STATION, userId: OWNER, status: "idle" },
    { ...row, id: ACROSS, stationId: FOREIGN_STATION, userId: OWNER, status: "idle" },
  ]);
  // Another workspace's node and station, which ACROSS (in the bootstrap tenant) names.
  await db.insert(nodes).values({
    id: FOREIGN_NODE, userId: OWNER, tenantId: foreignTenant, name: "Foreign node", hostname: "foreign",
    os: "linux", arch: "arm64", secretHash: "x",
  });
  await db.insert(stations).values({
    id: FOREIGN_STATION, userId: OWNER, tenantId: foreignTenant, nodeId: FOREIGN_NODE, harness: "claude-code",
    stationKey: `claude-code:${RUN}fx`, kind: "leaf", displayName: "Foreign agent", capabilities: ["acp"],
  });
  await db.insert(acpEvents).values(
    Array.from({ length: 1001 }, (_, i) => ({
      sessionId: LONG, tenantId: BOOTSTRAP_TENANT_ID, seq: i + 1, type: "state", payload: { status: "idle" }, createdAt: now,
    })),
  );
  await db.insert(acpEvents).values(
    (["state", "a-type-from-the-future", "state"] as const).map((type, i) => ({
      sessionId: ODD, tenantId: BOOTSTRAP_TENANT_ID, seq: i + 1, type, payload: {}, createdAt: now,
    })),
  );
  await db.insert(acpEvents).values(
    EVENTS.map(([type, payload], i) => ({
      sessionId: SESSION, tenantId: BOOTSTRAP_TENANT_ID, seq: i + 1, type, payload, createdAt: now,
    })),
  );
  await db.insert(acpEvents).values({
    sessionId: SIBLING, tenantId: BOOTSTRAP_TENANT_ID, seq: 1, type: "user-prompt", payload: { text: "sibling" }, createdAt: now,
  });
});

afterAll(async () => {
  await rawSql`DELETE FROM acp_sessions WHERE id IN ${rawSql([SESSION, ORPHAN, SIBLING, OTHERS, LONG, ODD, ACROSS])}`;
  await rawSql`DELETE FROM nodes WHERE id IN ${rawSql([NODE, FOREIGN_NODE])}`;
});

/** Everyone who must not see SESSION, each with the headers that make them. */
const outsiders: Array<[string, Record<string, string>]> = [
  ["another member of the workspace", { "X-Test-User": OTHER }],
  ["a workspace admin who is not the owner", { "X-Test-User": OTHER, "X-Test-Role": "admin" }],
  ["the owner, acting in another workspace", { "X-Test-Tenant": "" }],
];
const asOutsider = (h: Record<string, string>) =>
  "X-Test-Tenant" in h ? { ...h, "X-Test-Tenant": foreignTenant } : h;

describe("GET /api/acp/sessions/:sessionId", () => {
  test("the owner gets the session in its station's context", async () => {
    const res = await get(ctx(SESSION));
    expect(res.status).toBe(200);
    const body = AcpSessionContext.parse(await res.json());
    expect(body.session).toMatchObject({ id: SESSION, stationId: STATION, userId: OWNER, status: "waiting", title: "Tidy the README" });
    expect(body.station).toEqual({ id: STATION, name: "Docs agent", harness: "claude-code", nodeId: NODE, capabilities: ["acp", "logs"] });
    expect(body.node).toEqual({ id: NODE, name: "Test node" });
  });

  test("a session whose station was removed still resolves, with no station or node", async () => {
    const res = await get(ctx(ORPHAN));
    expect(res.status).toBe(200);
    const body = AcpSessionContext.parse(await res.json());
    expect(body.session).toMatchObject({ id: ORPHAN, status: "ended" });
    expect(body.station).toBeNull();
    expect(body.node).toBeNull();
  });

  test("a station that is another workspace's is not named, nor its node", async () => {
    // Station ids are not secrets; the session row alone must not reach across workspaces.
    const res = await get(ctx(ACROSS));
    expect(res.status).toBe(200);
    const body = AcpSessionContext.parse(await res.json());
    expect(body.session.id).toBe(ACROSS);
    expect(body.station).toBeNull();
    expect(body.node).toBeNull();
  });

  for (const [who, headers] of outsiders) {
    test(`${who} gets 404, the same answer as an id that does not exist`, async () => {
      const res = await get(ctx(SESSION), asOutsider(headers));
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    });
  }

  test("an unknown id and a malformed one are the same 404", async () => {
    for (const id of [`acps_${crypto.randomUUID()}`, "x".repeat(300), "acps_%27%20OR%201%3D1", "acps_a.b"]) {
      const res = await get(ctx(id));
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }
  });

  test("anonymous is 401", async () => {
    expect((await get(ctx(SESSION), { "X-Test-User": "anonymous" })).status).toBe(401);
  });
});

describe("GET /api/acp/sessions/:sessionId/events", () => {
  test("the owner gets every stored event, in seq order, and only this session's", async () => {
    const res = await get(events(SESSION));
    expect(res.status).toBe(200);
    const body = AcpSessionEventsPage.parse(await res.json());
    expect(body.sessionId).toBe(SESSION);
    expect(body.events.map((e) => `${e.seq}:${e.type}`)).toEqual(EVENTS.map(([type], i) => `${i + 1}:${type}`));
    expect(body.events.every((e) => e.sessionId === SESSION)).toBe(true);
    expect(body.events[1]?.payload).toEqual({ text: "Tidy the README" });
    expect(body.nextAfter).toBeNull();
  });

  test("pages by seq: `limit` cuts, `nextAfter` resumes, the last page says it is the last", async () => {
    const first = AcpSessionEventsPage.parse(await (await get(events(SESSION, "?limit=2"))).json());
    expect(first.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(first.nextAfter).toBe(2);
    const second = AcpSessionEventsPage.parse(await (await get(events(SESSION, `?after=${first.nextAfter}&limit=2`))).json());
    expect(second.events.map((e) => e.seq)).toEqual([3, 4]);
    expect(second.nextAfter).toBe(4);
    const last = AcpSessionEventsPage.parse(await (await get(events(SESSION, "?after=4&limit=2"))).json());
    expect(last.events.map((e) => e.seq)).toEqual([5]);
    expect(last.nextAfter).toBeNull();
  });

  test("a page that ends exactly on the last event still says there is no more", async () => {
    const body = AcpSessionEventsPage.parse(await (await get(events(SESSION, "?after=3&limit=2"))).json());
    expect(body.events.map((e) => e.seq)).toEqual([4, 5]);
    expect(body.nextAfter).toBeNull();
  });

  test("an over-large limit is clamped to 1000, not refused, and says more follows", async () => {
    const res = await get(events(LONG, "?limit=100000"));
    expect(res.status).toBe(200);
    const body = AcpSessionEventsPage.parse(await res.json());
    expect(body.events).toHaveLength(1000);
    expect(body.nextAfter).toBe(1000);
    const rest = AcpSessionEventsPage.parse(await (await get(events(LONG, "?after=1000&limit=100000"))).json());
    expect(rest.events.map((e) => e.seq)).toEqual([1001]);
    expect(rest.nextAfter).toBeNull();
  });

  test("no limit is a page of 500", async () => {
    const body = AcpSessionEventsPage.parse(await (await get(events(LONG))).json());
    expect(body.events).toHaveLength(500);
    expect(body.nextAfter).toBe(500);
  });

  test("an event type the contract does not know is skipped, and the cursor still moves past it", async () => {
    const first = AcpSessionEventsPage.parse(await (await get(events(ODD, "?limit=2"))).json());
    expect(first.events.map((e) => e.seq)).toEqual([1]);
    expect(first.nextAfter).toBe(2); // the row read, not the last event kept: seq 2 is never re-read
    const second = AcpSessionEventsPage.parse(await (await get(events(ODD, `?after=${first.nextAfter}`))).json());
    expect(second.events.map((e) => e.seq)).toEqual([3]);
    expect(second.nextAfter).toBeNull();
  });

  test("a cursor or limit that is not a whole number is 400", async () => {
    for (const q of ["?after=-1", "?after=abc", "?after=1.5", "?limit=0", "?limit=x"]) {
      const res = await get(events(SESSION, q));
      expect(res.status, q).toBe(400);
    }
  });

  for (const [who, headers] of outsiders) {
    test(`${who} gets 404 for the events too`, async () => {
      const res = await get(events(SESSION), asOutsider(headers));
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    });
  }

  test("someone else's session with a bad range is still 404: ownership is decided first", async () => {
    for (const [who, headers] of outsiders) {
      const res = await get(events(SESSION, "?after=abc"), asOutsider(headers));
      expect(res.status, who).toBe(404);
    }
  });

  test("an unknown id and a malformed one are the same 404, before any range check", async () => {
    for (const id of [`acps_${crypto.randomUUID()}`, "x".repeat(300)]) {
      const res = await get(events(id, "?after=abc"));
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }
  });

  test("anonymous is 401", async () => {
    expect((await get(events(SESSION), { "X-Test-User": "anonymous" })).status).toBe(401);
  });
});
