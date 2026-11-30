process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://agentpod:agentpod-dev-password@localhost:5434/agentpod";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { ensurePgMigrations } from "../helpers/pg-migrations";
import { createTestUser, deleteTestUsers } from "../helpers/database";
import { signPlaneToken } from "../helpers/fake-plane";
import { rawSql } from "../../src/db/drizzle";
import { tenantForOrg } from "../../src/auth/org-plane/tenant";
import { BOOTSTRAP_TENANT_ID } from "../../src/auth/tenant";
import { authMiddleware } from "../../src/auth/middleware";
import { adminRouter } from "../../src/routes/admin";

/**
 * `fleet bench watch|unwatch` reach a card's bench through the admin guard, with a real plane token,
 * so the caller's role is the one its `orgRole` carries. Watching reads a card's bench: a member of
 * the workspace is refused before anything is looked up or asked.
 */

const RUN = crypto.randomUUID().slice(0, 8);
/**
 * This suite's own organization, so its own tenant. Never TEST_ORG: that resolves to the bootstrap
 * tenant (migration 0055), which other suites share, and the unreadable ledger rows planted below are
 * permanent (the ledger refuses deletes). In a shared tenant they would read every station as held.
 */
const ORG = "org_" + crypto.randomUUID().replace(/-/g, "").slice(0, 20);
const PUBLIC_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHdhdGNoZXIta2V5LWZpeHR1cmU watcher@example";
let MEMBER: string;
let ADMIN: string;
let TENANT: string;
const BROKEN = [`attempt_wbroken_a_${RUN}`, `attempt_wbroken_b_${RUN}`];

const app = new Hono().use("/api/*", authMiddleware).route("/api/admin", adminRouter);

/** A prepared ledger row whose stored text is exactly `prepareRequest`, and nothing in it checks. */
const insertUnreadable = (attemptId: string, prepareRequest: string) => rawSql`
  INSERT INTO checkpoint_dispatches (tenant_id, board_id, run_id, lease_epoch, attempt_id, profile, claim, authority,
    prepare_request, prepare_sha256, phase, prepared)
  VALUES (${TENANT}, 'brd_wbroken', ${"run_" + attemptId}, 1, ${attemptId}, '{', '{', '{', ${prepareRequest}, ${"0".repeat(64)},
    'prepared', '{}')`;

async function call(sub: string, orgRole: string, path: string, body: unknown) {
  const headers = { Authorization: `Bearer ${await signPlaneToken({ sub, orgRole, org: ORG })}`, "Content-Type": "application/json" };
  const res = await app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // Not JSON: left undefined.
  }
  return { status: res.status, json };
}

beforeAll(async () => {
  await ensurePgMigrations();
  MEMBER = (await createTestUser({ email: `bench-watch-member-${RUN}@example.com` })).id;
  ADMIN = (await createTestUser({ email: `bench-watch-admin-${RUN}@example.com` })).id;
  const t = await tenantForOrg({ org: ORG, ent: ["agentpod"] });
  if (!t.ok) throw new Error("tenant resolution refused");
  TENANT = t.tenantId;
  if (TENANT === BOOTSTRAP_TENANT_ID) throw new Error("this suite must not write to the bootstrap tenant");
});

afterAll(async () => {
  // The ledger refuses deletes (checkpoint_dispatch_immutable); the rows carry this run's ids, as other suites' do.
  await deleteTestUsers([MEMBER, ADMIN]);
});

describe("POST /api/admin/bench/watch and /unwatch", () => {
  test("admin-only: a non-admin gets 403 from /api/admin/bench/watch", async () => {
    const watch = await call(MEMBER, "member", "/api/admin/bench/watch", { cardId: "card_abcdef123", publicKey: PUBLIC_KEY });
    expect(watch.status).toBe(403);
    const unwatch = await call(MEMBER, "member", "/api/admin/bench/unwatch", { cardId: "card_abcdef123" });
    expect(unwatch.status).toBe(403);
  });

  test("an admin naming a card with no prepared attempt gets 404 no bench for this card", async () => {
    const card = `card_${RUN.replace(/-/g, "")}nobench`;
    const watch = await call(ADMIN, "admin", "/api/admin/bench/watch", { cardId: card, publicKey: PUBLIC_KEY, hours: 2 });
    expect(watch).toEqual({ status: 404, json: { error: "no bench for this card" } });
    const unwatch = await call(ADMIN, "admin", "/api/admin/bench/unwatch", { cardId: card });
    expect(unwatch).toEqual({ status: 404, json: { error: "no bench for this card" } });
  });

  test("a body the contract refuses is 400 before any lookup", async () => {
    expect((await call(ADMIN, "admin", "/api/admin/bench/watch", { cardId: "card_abcdef123", publicKey: PUBLIC_KEY, hours: 25 })).status)
      .toBe(400);
    expect((await call(ADMIN, "admin", "/api/admin/bench/watch", { cardId: "card_abcdef123", publicKey: PUBLIC_KEY, token: "x" })).status)
      .toBe(400);
    expect((await call(ADMIN, "admin", "/api/admin/bench/unwatch", { cardId: "not-a-card" })).status).toBe(400);
  });

  test("an unreadable ledger row never blocks another card, and never grants its own", async () => {
    const card = `card_${RUN}broken`;
    // Another card's row that is not JSON at all, and this card's own row that names it but does not parse.
    await insertUnreadable(BROKEN[0] ?? "", "not json {");
    await insertUnreadable(BROKEN[1] ?? "", `{"identity":{"card_id":"${card}"`);
    const other = await call(ADMIN, "admin", "/api/admin/bench/watch", { cardId: `card_${RUN}elsewhere`, publicKey: PUBLIC_KEY });
    expect(other).toEqual({ status: 404, json: { error: "no bench for this card" } });
    const own = await call(ADMIN, "admin", "/api/admin/bench/watch", { cardId: card, publicKey: PUBLIC_KEY });
    expect(own).toEqual({ status: 404, json: { error: "no bench for this card" } });
  });
});
