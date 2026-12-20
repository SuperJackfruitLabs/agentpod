/**
 * Per-principal forge tokens on a node's own broker (`target: "node-broker"`): the reconcile
 * pre-pass reads the organization plane's access grants and the forge's repositories, and keeps
 * one minted grant per (node, principal) through the existing lifecycle — create → mint → seal to
 * the node broker's key → deliver (with the principal) → verify; a changed repo set or preset
 * rotates; a principal no longer wanted on the node is revoked. Any read failure changes nothing.
 * Station grants are not touched. No token reaches any sink.
 */
process.env.DATABASE_URL =
  process.env.DATABASE_URL || "postgres://agentpod:agentpod-dev-password@localhost:5434/agentpod";
process.env.NODE_ENV = "test";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { and, eq, ne } from "drizzle-orm";

import { db, rawSql } from "../../src/db/drizzle";
import { stationForgeApiGrants as g } from "../../src/db/schema/forge-api-grants";
import { BOOTSTRAP_TENANT_ID } from "../../src/db/schema/tenants";
import type { AccessGrants, AccessVerb, PrincipalAccess } from "../../src/auth/org-plane/access-grants";
import { createForgeApiGrant } from "../../src/services/forge-api/station-forge-api";
import { createFailureTracker, runForgeApiReconcile } from "../../src/services/forge-api/reconcile";
import {
  NODE_FENCE_ACK,
  principalGrantsFromEnv,
  type PrincipalGrantSource,
} from "../../src/services/forge-api/principal-grants";
import { ensurePgMigrations } from "../helpers/pg-migrations";
import { createTestUser } from "../helpers/database";
import { forgetPrincipals } from "../helpers/principals";
import {
  FORGE,
  PUBLIC_KEY,
  captureConsole,
  grantInput,
  harness,
  insertNode,
  insertStation,
  loadGrant,
  newAgent,
  type Fixture,
  type Harness,
} from "../helpers/forge-api-harness";

const RUN = `fpg${crypto.randomUUID().slice(0, 8)}`;
const OWNER = `test-user-${RUN}`;
const f: Fixture = { run: RUN, owner: OWNER, tenant: "", handles: [], seq: 0 };
let nodeSeq = 0;
let prnSeq = 0;

async function freshNode() {
  const id = `node_${RUN}_${nodeSeq++}`;
  await insertNode(f, id);
  return id;
}
const newPrn = () => `prn_${RUN}${String(prnSeq++).padStart(4, "0")}`;

type Plane = { principals: PrincipalAccess[]; fail?: "list" | "grants" };

function access(principal: string, forge: string | null, grants: { resource: string; verbs: AccessVerb[] }[], status: PrincipalAccess["status"] = "active"): PrincipalAccess {
  return {
    principal,
    status,
    accounts: forge ? { forge } : {},
    grants: grants.map((x) => ({ system: "forge", resource: x.resource, verbs: x.verbs, expiresAt: null, source: "test" })),
  };
}

const REPOS = [
  { name: "acme/widgets", closed: false },
  { name: "acme/gadgets", closed: false },
  { name: "acme/vault", closed: true },
  { name: "acme/docs", closed: false },
];

function source(plane: Plane, opts: { repos?: () => Promise<{ name: string; closed: boolean }[]> } = {}) {
  const ensured: string[] = [];
  const src: PrincipalGrantSource = {
    instance: FORGE,
    plane: () => ({
      async listPrincipals() {
        if (plane.fail === "list") throw new Error("org plane: listing principals failed (HTTP 503).");
        return plane.principals.map((p) => ({ id: p.principal, kind: "agent", handle: p.principal, displayName: null, organizationId: null, suspended: p.status === "suspended", grant: null }));
      },
      async accessGrants(ids: string[]): Promise<AccessGrants> {
        if (plane.fail === "grants") throw new Error("org plane: access grants failed (HTTP 503).");
        return { policyVersion: 1, generatedAt: new Date().toISOString(), principals: plane.principals.filter((p) => ids.includes(p.principal)) };
      },
    }),
    repos: opts.repos ?? (async () => REPOS),
    ensureAccount: async (login) => {
      ensured.push(login);
    },
  };
  return { src, ensured };
}

/** The node broker answers status as registered, and verifies without naming a login. */
function nodeBroker(h: Harness, opts: { registered?: boolean } = {}) {
  const station = must(h.replies["forge.api.status"]);
  h.replies["forge.api.status"] = (params, nodeId) =>
    field(params, "target") === "node-broker"
      ? { ok: true, data: { grants: [], publicKey: PUBLIC_KEY, target: "node-broker", registered: opts.registered ?? true } }
      : station(params, nodeId);
  // As the node answers: the slot was accepted and access is loaded; no login (it makes no read).
  h.replies["forge.api.verify"] = () => ({ ok: true, data: { ok: true, isolation: "same-user", reason: "slot-accepted-access-loaded" } });
}

/** Records every provider call (mint with its spec, revoke) in order. */
function recordProvider(h: Harness) {
  const log: { op: "mint" | "revoke"; account: string; name: string; repositories?: string[]; scopes?: string[] }[] = [];
  const order: string[] = [];
  const request = h.deps.broker.request.bind(h.deps.broker);
  h.deps.broker.request = async (nodeId, verb, params, o) => {
    order.push(verb);
    return request(nodeId, verb, params, o);
  };
  const mint = must(h.provider.mint?.bind(h.provider));
  const revoke = must(h.provider.revoke?.bind(h.provider));
  h.provider.mint = async (account, spec) => {
    order.push("mint");
    log.push({ op: "mint", account, name: spec.name, repositories: spec.repositories.map((r) => `${r.owner}/${r.name}`), scopes: spec.scopes });
    return mint(account, spec);
  };
  h.provider.revoke = async (account, handle) => {
    order.push("revoke");
    log.push({ op: "revoke", account, name: handle.name });
    return revoke(account, handle);
  };
  return Object.assign(log, { order });
}

const sweep = (h: Harness, nodeId: string, src: PrincipalGrantSource | null, extra: Record<string, unknown> = {}) =>
  runForgeApiReconcile({ ...h.deps, nodeId, isNodeOnline: () => true, failures: createFailureTracker(), principalGrants: src, ...extra });

/** The value, or a failed test: no non-null assertions. */
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object";
/** One field of a frame's params, or undefined. */
const field = (v: unknown, key: string): unknown => (isObject(v) ? v[key] : undefined);

function must<T>(v: T | undefined | null, what = "value"): T {
  if (v === undefined || v === null) throw new Error(`expected a ${what}`);
  return v;
}
const tokenName = (r: { tokenHandle: { name: string } | null }) => must(r.tokenHandle, "token handle").name;

const nodeGrants = (nodeId: string) =>
  db.select().from(g).where(and(eq(g.nodeId, nodeId), ne(g.state, "revoked")));

let con: ReturnType<typeof captureConsole>;
beforeEach(() => {
  con = captureConsole();
});
afterEach(() => {
  con.restore();
});

beforeAll(async () => {
  await ensurePgMigrations();
  await createTestUser({ id: OWNER, email: `${OWNER}@example.com`, name: "FPG" });
  f.tenant = BOOTSTRAP_TENANT_ID;
});

afterAll(async () => {
  await rawSql`DELETE FROM bench_stages WHERE name LIKE ${`${RUN}-%`}`;
  await rawSql`DELETE FROM station_forge_api_grants WHERE node_id LIKE ${`node_${RUN}_%`} OR station_id_snapshot LIKE ${`station_${RUN}_%`}`;
  await rawSql`DELETE FROM station_audit WHERE node_id LIKE ${`node_${RUN}_%`} OR user_id = ${OWNER}`;
  await rawSql`DELETE FROM stations WHERE user_id = ${OWNER}`;
  await rawSql`DELETE FROM nodes WHERE user_id = ${OWNER}`;
  await forgetPrincipals({ handles: f.handles });
});

/** No minted secret in logs, audit rows, grant rows, frames or the reports. */
async function assertNoLeak(h: Harness, nodeId: string, extra: unknown[] = []) {
  expect(h.secrets.length).toBeGreaterThan(0);
  const audit = JSON.stringify(await rawSql`SELECT * FROM station_audit WHERE node_id = ${nodeId}`);
  const rows = JSON.stringify(await rawSql`SELECT * FROM station_forge_api_grants WHERE node_id = ${nodeId}`);
  const sinks = [con.lines.join("\n"), audit, rows, JSON.stringify(h.calls), ...extra.map((e) => JSON.stringify(e))];
  for (const s of h.secrets) for (const text of sinks) expect(text.includes(s)).toBe(false);
}

describe("desired grants", () => {
  test("two principals on one node get two grants, distinct tokens, each delivered with its principal", async () => {
    const h = harness();
    nodeBroker(h);
    const provider = recordProvider(h);
    const node = await freshNode();
    const [p1, p2] = [newPrn(), newPrn()];
    await insertStation(f, node, { principalId: p1 });
    await insertStation(f, node, { principalId: p2 });
    const { src, ensured } = source({
      principals: [
        access(p1, `${RUN}-one`, [{ resource: "acme/*", verbs: ["read"] }, { resource: "acme/widgets", verbs: ["propose"] }]),
        access(p2, `${RUN}-two`, [{ resource: "acme/docs", verbs: ["read"] }]),
      ],
    });

    const report = await sweep(h, node, src);

    const rows = (await nodeGrants(node)).toSorted((a, b) => a.account.localeCompare(b.account));
    const [r0, r1] = [must(rows[0]), must(rows[1])];
    expect(rows.map((r) => [r.principalId, r.account, r.target, r.stationId, r.state])).toEqual([
      [p1, `${RUN}-one`, "node-broker", null, "verified"],
      [p2, `${RUN}-two`, "node-broker", null, "verified"],
    ]);
    // read ∪ propose, sorted; closed repos only by exact name; preset follows propose.
    expect(r0.repositories).toEqual(["acme/docs", "acme/gadgets", "acme/widgets"]);
    expect(r0.preset).toBe("pull-requests");
    expect(r1.repositories).toEqual(["acme/docs"]);
    expect(r1.preset).toBe("read");
    for (const r of rows) {
      expect(r.sameUserAckBy).toBe(NODE_FENCE_ACK);
      expect(r.sameUserAckAt).not.toBeNull();
      expect(r.mode).toBe("minted");
      expect(r.instance).toBe(FORGE);
    }
    expect(ensured.toSorted()).toEqual([`${RUN}-one`, `${RUN}-two`]);

    // Two tokens, one per account, scoped to that account's repos.
    const mints = provider.filter((x) => x.op === "mint");
    expect(mints.map((m) => m.account).toSorted()).toEqual([`${RUN}-one`, `${RUN}-two`]);
    expect(new Set(mints.map((m) => m.name)).size).toBe(2);
    const two = must(mints.find((m) => m.account === `${RUN}-two`));
    expect(two.repositories).toEqual(["acme/docs"]);
    expect(two.scopes).toEqual(["read:repository", "read:user"]);

    const delivers = h.callsOf("forge.api.deliver").map((c) => (isObject(c.params) ? c.params : {}));
    expect(delivers.map((d) => String(d.principal)).toSorted((a, b) => a.localeCompare(b))).toEqual([p1, p2].toSorted((a, b) => a.localeCompare(b)));
    for (const d of delivers) {
      expect(d.target).toBe("node-broker");
      expect(d.serviceName).toBe("forge");
      expect(d.stationId).toBeUndefined();
      expect(d.stationKey).toBeUndefined();
      expect(String(d.sealed)).toStartWith("stk-handover-v1:");
    }
    for (const c of h.callsOf("forge.api.verify")) expect(field(c.params, "target")).toBe("node-broker");
    expect(h.calls.every((c) => c.nodeId === node)).toBe(true);
    expect(report.principalGrants?.outcome).toBe("applied");

    // The audit says who: the reconcile actor.
    const audit = await rawSql`SELECT user_id, verb FROM station_audit WHERE node_id = ${node} AND verb = 'forge.api.grant'`;
    expect(audit.map((a) => a.user_id)).toEqual(["system:forge-reconcile", "system:forge-reconcile"]);

    // A second sweep with nothing changed does nothing.
    h.reset();
    await sweep(h, node, src);
    expect(h.minted).toEqual([]);
    expect(h.revoked).toEqual([]);
    expect(h.callsOf("forge.api.deliver")).toEqual([]);
    await assertNoLeak(h, node, [report]);
  });

  test("a node whose broker is not registered as a node broker gets nothing", async () => {
    const h = harness();
    nodeBroker(h, { registered: false });
    const node = await freshNode();
    const p = newPrn();
    await insertStation(f, node, { principalId: p });
    const { src } = source({ principals: [access(p, `${RUN}-nr`, [{ resource: "acme/docs", verbs: ["read"] }])] });
    await sweep(h, node, src);
    expect(await nodeGrants(node)).toEqual([]);
    expect(h.minted).toEqual([]);
    expect(h.callsOf("forge.api.deliver")).toEqual([]);
  });

  test("a principal without a forge account or forge grants gets nothing", async () => {
    const h = harness();
    nodeBroker(h);
    const node = await freshNode();
    const [a, b] = [newPrn(), newPrn()];
    await insertStation(f, node, { principalId: a });
    await insertStation(f, node, { principalId: b });
    const { src } = source({
      principals: [access(a, null, [{ resource: "acme/docs", verbs: ["read"] }]), access(b, `${RUN}-nogrants`, [{ resource: "acme/vault-x", verbs: ["publish"] }])],
    });
    await sweep(h, node, src);
    expect(await nodeGrants(node)).toEqual([]);
    expect(h.minted).toEqual([]);
  });
});

describe("changes", () => {
  test("a grant change shrinking the repos rotates: the narrower token is minted, delivered, verified, then the old one revoked", async () => {
    const h = harness();
    nodeBroker(h);
    const provider = recordProvider(h);
    const node = await freshNode();
    const p = newPrn();
    await insertStation(f, node, { principalId: p });
    const plane: Plane = { principals: [access(p, `${RUN}-rot`, [{ resource: "acme/*", verbs: ["propose"] }])] };
    const { src } = source(plane);
    await sweep(h, node, src);
    const before = must((await nodeGrants(node))[0]);
    expect(before.repositories).toEqual(["acme/docs", "acme/gadgets", "acme/widgets"]);
    expect(before.preset).toBe("pull-requests");
    const oldName = tokenName(before);

    plane.principals = [access(p, `${RUN}-rot`, [{ resource: "acme/docs", verbs: ["read"] }])];
    h.reset();
    provider.length = 0;
    provider.order.length = 0;
    const report = await sweep(h, node, src);

    const after = must((await nodeGrants(node))[0]);
    expect(after.id).toBe(before.id);
    expect(after.state).toBe("verified");
    expect(after.generation).toBe(before.generation + 1);
    expect(after.repositories).toEqual(["acme/docs"]);
    expect(after.preset).toBe("read");
    expect(must(after.tokenHandle).previous).toBeUndefined();
    expect(provider.map((x) => [x.op, x.repositories ?? x.name])).toEqual([
      ["mint", ["acme/docs"]],
      ["revoke", oldName],
    ]);
    expect(must(provider[0]).scopes).toEqual(["read:repository", "read:user"]);
    // The node verified the new token BEFORE the old one was revoked.
    expect(provider.order.filter((v) => v !== "forge.api.status")).toEqual(["mint", "forge.api.deliver", "forge.api.verify", "revoke"]);
    expect(field(must(h.callsOf("forge.api.deliver")[0]).params, "repositories")).toEqual(["acme/docs"]);
    expect(report.principalGrants?.rotated).toEqual([before.id]);
    await assertNoLeak(h, node, [report]);
  });

  test("a widening rotation the node refuses is undone; the old (narrower) scope stays and the next sweep tries again", async () => {
    const h = harness();
    nodeBroker(h);
    const node = await freshNode();
    const p = newPrn();
    await insertStation(f, node, { principalId: p });
    const plane: Plane = { principals: [access(p, `${RUN}-undo`, [{ resource: "acme/widgets", verbs: ["read"] }])] };
    const { src } = source(plane);
    await sweep(h, node, src);
    const before = must((await nodeGrants(node))[0]);

    plane.principals = [access(p, `${RUN}-undo`, [{ resource: "acme/*", verbs: ["read"] }])];
    h.replies["forge.api.deliver"] = () => ({ ok: false, error: "station-not-hosted: refused" });
    await sweep(h, node, src);
    const undone = must((await nodeGrants(node))[0]);
    expect(undone.id).toBe(before.id);
    expect(undone.generation).toBe(before.generation);
    expect(undone.repositories).toEqual(["acme/widgets"]);
    expect(tokenName(undone)).toBe(tokenName(before));
    expect(undone.stateReason).toStartWith("rotation-failed");

    h.replies["forge.api.deliver"] = () => ({ ok: true, data: { ok: true, stored: true, isolation: "separate-user" } });
    await sweep(h, node, src);
    const done = must((await nodeGrants(node))[0]);
    expect(done.repositories).toEqual(["acme/docs", "acme/gadgets", "acme/widgets"]);
    expect(done.state).toBe("verified");
  });

  test("a narrowing rotation that fails revokes the grant, old token included; the next sweep recreates it narrower", async () => {
    const h = harness();
    nodeBroker(h);
    const node = await freshNode();
    const p = newPrn();
    await insertStation(f, node, { principalId: p });
    const plane: Plane = { principals: [access(p, `${RUN}-narrow`, [{ resource: "acme/*", verbs: ["propose"] }])] };
    const { src } = source(plane);
    await sweep(h, node, src);
    const before = must((await nodeGrants(node))[0]);

    plane.principals = [access(p, `${RUN}-narrow`, [{ resource: "acme/docs", verbs: ["read"] }])];
    h.replies["forge.api.deliver"] = () => ({ ok: false, error: "station-not-hosted: refused" });
    h.reset();
    await sweep(h, node, src);
    expect((await loadGrant(before.id)).state).toBe("revoked");
    expect(h.revoked.map((r) => r.name)).toContain(tokenName(before));
    expect(await nodeGrants(node)).toEqual([]);

    h.replies["forge.api.deliver"] = () => ({ ok: true, data: { ok: true, stored: true, isolation: "separate-user" } });
    await sweep(h, node, src);
    const fresh = must((await nodeGrants(node))[0]);
    expect(fresh.id).not.toBe(before.id);
    expect(fresh.repositories).toEqual(["acme/docs"]);
    expect(fresh.preset).toBe("read");
    expect(fresh.state).toBe("verified");
  });

  test("a principal suspended in accounts is revoked: wipe on the node broker, token revoked at the forge", async () => {
    const h = harness();
    nodeBroker(h);
    const node = await freshNode();
    const [p, q] = [newPrn(), newPrn()];
    await insertStation(f, node, { principalId: p });
    await insertStation(f, node, { principalId: q });
    const plane: Plane = {
      principals: [access(p, `${RUN}-sus`, [{ resource: "acme/docs", verbs: ["read"] }]), access(q, `${RUN}-stay`, [{ resource: "acme/docs", verbs: ["read"] }])],
    };
    const { src } = source(plane);
    await sweep(h, node, src);
    const grants = await nodeGrants(node);
    const mine = must(grants.find((r) => r.principalId === p));

    plane.principals[0] = { ...must(plane.principals[0]), status: "suspended" };
    h.reset();
    const report = await sweep(h, node, src);

    const row = await loadGrant(mine.id);
    expect(row.state).toBe("revoked");
    expect(h.revoked).toEqual([{ account: `${RUN}-sus`, name: tokenName(mine) }]);
    expect(h.callsOf("forge.api.revoke").map((c) => c.params)).toEqual([{ target: "node-broker", principal: p, grantId: mine.id }]);
    expect(report.principalGrants?.revoked).toEqual([mine.id]);
    // The other principal is untouched.
    expect((await nodeGrants(node)).map((r) => r.principalId)).toEqual([q]);
    const audit = await rawSql`SELECT user_id FROM station_audit WHERE node_id = ${node} AND verb = 'forge.api.revoking'`;
    expect(audit.map((a) => a.user_id)).toEqual(["system:forge-reconcile"]);
  });

  test("a principal whose forge account changed is revoked (old account's token), then recreated for the new account", async () => {
    const h = harness();
    nodeBroker(h);
    const node = await freshNode();
    const p = newPrn();
    await insertStation(f, node, { principalId: p });
    const plane: Plane = { principals: [access(p, `${RUN}-before`, [{ resource: "acme/docs", verbs: ["read"] }])] };
    const { src } = source(plane);
    await sweep(h, node, src);
    const old = must((await nodeGrants(node))[0]);
    expect(old.account).toBe(`${RUN}-before`);

    plane.principals[0] = access(p, `${RUN}-after`, [{ resource: "acme/docs", verbs: ["read"] }]);
    h.reset();
    const report = await sweep(h, node, src);

    expect((await loadGrant(old.id)).state).toBe("revoked");
    expect(h.revoked).toEqual([{ account: `${RUN}-before`, name: tokenName(old) }]);
    expect(report.principalGrants?.revoked).toEqual([old.id]);
    const audit = await rawSql`SELECT params_summary->>'action' AS action FROM station_audit WHERE node_id = ${node} AND verb = 'forge.api.revoking'`;
    expect(audit.map((a) => a.action)).toEqual(["revoking:account-changed"]);

    await sweep(h, node, src);
    const fresh = must((await nodeGrants(node))[0]);
    expect(fresh.id).not.toBe(old.id);
    expect(fresh.account).toBe(`${RUN}-after`);
  });

  test("a principal that left the node is revoked there", async () => {
    const h = harness();
    nodeBroker(h);
    const node = await freshNode();
    const p = newPrn();
    const st = await insertStation(f, node, { principalId: p });
    const { src } = source({ principals: [access(p, `${RUN}-left`, [{ resource: "acme/docs", verbs: ["read"] }])] });
    await sweep(h, node, src);
    const row = must((await nodeGrants(node))[0]);
    await rawSql`UPDATE stations SET principal_id = NULL WHERE id = ${st.id}`;
    await sweep(h, node, src);
    expect((await loadGrant(row.id)).state).toBe("revoked");
  });
});

describe("read failures change nothing", () => {
  for (const [what, plane, repos] of [
    ["the accounts listing", "list", undefined],
    ["the access grants", "grants", undefined],
    ["the forge repositories", undefined, async () => Promise.reject(new Error("forge: reading the organization's repositories failed (HTTP 502)."))],
  ] as const) {
    test(`an outage in ${what}: no mint, no revoke, no frame`, async () => {
      const h = harness();
      nodeBroker(h);
      const node = await freshNode();
      const [p, q] = [newPrn(), newPrn()];
      await insertStation(f, node, { principalId: p });
      await insertStation(f, node, { principalId: q });
      const live: Plane = { principals: [access(p, `${RUN}-o1`, [{ resource: "acme/docs", verbs: ["read"] }])] };
      await sweep(h, node, source(live).src);
      const before = await nodeGrants(node);
      expect(before.length).toBe(1);

      // Now p is gone and q is new — but a source cannot be read.
      const changed: Plane = { principals: [access(q, `${RUN}-o2`, [{ resource: "acme/docs", verbs: ["read"] }])], fail: plane };
      h.reset();
      const report = await sweep(h, node, source(changed, { repos }).src);
      expect(h.minted).toEqual([]);
      expect(h.revoked).toEqual([]);
      expect(h.calls).toEqual([]);
      expect(await nodeGrants(node)).toEqual(before);
      expect(report.principalGrants?.outcome).toBe("skipped");
      expect(report.principalGrants?.reason).toBe(what === "the forge repositories" ? "forge-unreadable" : "accounts-unreadable");
    });
  }

  test("an empty principal list while node-broker grants exist changes nothing", async () => {
    const h = harness();
    nodeBroker(h);
    const node = await freshNode();
    const p = newPrn();
    await insertStation(f, node, { principalId: p });
    await sweep(h, node, source({ principals: [access(p, `${RUN}-e`, [{ resource: "acme/docs", verbs: ["read"] }])] }).src);
    h.reset();
    const report = await sweep(h, node, source({ principals: [] }).src);
    expect(h.revoked).toEqual([]);
    expect((await nodeGrants(node)).length).toBe(1);
    expect(report.principalGrants?.reason).toBe("no-principals");
  });
});

/** The gate never calls the plane. */
const noPlane = (): never => {
  throw new Error("the gate must not call the plane");
};

describe("gate and station grants", () => {
  test("off unless FORGE_PRINCIPAL_GRANTS=1 with a forge and FORGE_SYNC_ORG", () => {
    const forge = { baseUrl: FORGE, adminToken: "admin-not-real" };
    expect(principalGrantsFromEnv({}, forge, noPlane)).toBeNull();
    expect(principalGrantsFromEnv({ FORGE_PRINCIPAL_GRANTS: "true", FORGE_SYNC_ORG: "acme" }, forge, noPlane)).toBeNull();
    expect(principalGrantsFromEnv({ FORGE_PRINCIPAL_GRANTS: "1" }, forge, noPlane)).toBeNull();
    expect(principalGrantsFromEnv({ FORGE_PRINCIPAL_GRANTS: "1", FORGE_SYNC_ORG: "acme" }, null, noPlane)).toBeNull();
    expect(principalGrantsFromEnv({ FORGE_PRINCIPAL_GRANTS: "1", FORGE_SYNC_ORG: "acme" }, forge, noPlane)?.instance).toBe(FORGE);
  });

  test("without the pre-pass nothing is asked; a station grant on the same node is left exactly as it is", async () => {
    const h = harness();
    nodeBroker(h);
    const node = await freshNode();
    const agent = await newAgent(f);
    const st = await insertStation(f, node, { principalId: agent.principalId });
    h.setLogin(agent.handle);
    const stationGrant = await createForgeApiGrant(h.deps, grantInput(f, st.id));
    h.reset();

    await sweep(h, node, null);
    expect(h.calls).toEqual([]);

    // With the pre-pass on and the occupant holding forge grants, the station grant is untouched.
    const snapshot = await loadGrant(stationGrant.id);
    const { src } = source({ principals: [access(agent.principalId, `${RUN}-st`, [{ resource: "acme/docs", verbs: ["read"] }])] });
    await sweep(h, node, src);
    const after = await loadGrant(stationGrant.id);
    expect(after).toEqual(snapshot);
    expect(after.state).toBe(stationGrant.state);
    expect(after.generation).toBe(stationGrant.generation);
    expect(after.target).toBe("station");
    expect(h.revoked).toEqual([]);
    const nb = await nodeGrants(node);
    expect(nb.filter((r) => r.target === "node-broker").map((r) => r.principalId)).toEqual([agent.principalId]);
  });
});

describe("flag off", () => {
  test("without the pre-pass a live node-broker grant is revoked, never minted or delivered again", async () => {
    const h = harness();
    nodeBroker(h);
    const node = await freshNode();
    const p = newPrn();
    await insertStation(f, node, { principalId: p });
    await sweep(h, node, source({ principals: [access(p, `${RUN}-off`, [{ resource: "acme/docs", verbs: ["read"] }])] }).src);
    const row = must((await nodeGrants(node))[0]);
    // Also a never-delivered one: the sweep must not mint it.
    const p2 = newPrn();
    await insertStation(f, node, { principalId: p2 });
    await rawSql`INSERT INTO station_forge_api_grants (id, tenant_id, station_id, station_id_snapshot, target, node_id, provider, instance, mode, principal_id, account, repositories, preset, state, generation, created_by)
      VALUES (${`fag_${RUN}off`}, ${f.tenant}, NULL, ${`node-broker:${node}:${p2}`}, 'node-broker', ${node}, 'forgejo', ${FORGE}, 'minted', ${p2}, ${`${RUN}-off2`}, '["acme/docs"]'::jsonb, 'read', 'failed', 1, 'test')`;
    h.reset();

    await sweep(h, node, null);
    expect((await loadGrant(row.id)).state).toBe("revoked");
    expect((await loadGrant(`fag_${RUN}off`)).state).toBe("revoked");
    expect(h.minted).toEqual([]);
    expect(h.callsOf("forge.api.deliver")).toEqual([]);
    expect(h.callsOf("forge.api.verify")).toEqual([]);
    expect(h.revoked.map((r) => r.name)).toEqual([tokenName(row)]);
  });
});

describe("node status", () => {
  for (const [what, reply] of [
    ["an unknown error", { ok: false, error: "something broke" }],
    ["an unreadable reply", { ok: true, data: { nonsense: true } }],
    ["registered without a key", { ok: true, data: { grants: [], target: "node-broker", registered: true } }],
  ] as const) {
    test(`${what} from the node leaves its grants alone this sweep`, async () => {
      const h = harness();
      nodeBroker(h);
      const node = await freshNode();
      const p = newPrn();
      await insertStation(f, node, { principalId: p });
      const { src } = source({ principals: [access(p, `${RUN}-ns`, [{ resource: "acme/docs", verbs: ["read"] }])] });
      await sweep(h, node, src);
      const before = must((await nodeGrants(node))[0]);
      h.replies["forge.api.status"] = () => reply;
      h.reset();
      const report = await sweep(h, node, src);
      expect(await nodeGrants(node)).toEqual([before]);
      expect(h.revoked).toEqual([]);
      expect(report.principalGrants?.unknownNodes).toEqual([node]);
    });
  }

  test("the refusal node-broker-unregistered revokes the node's grants", async () => {
    const h = harness();
    nodeBroker(h);
    const node = await freshNode();
    const p = newPrn();
    await insertStation(f, node, { principalId: p });
    const { src } = source({ principals: [access(p, `${RUN}-nu`, [{ resource: "acme/docs", verbs: ["read"] }])] });
    await sweep(h, node, src);
    const before = must((await nodeGrants(node))[0]);
    h.replies["forge.api.status"] = () => ({ ok: false, error: "node-broker-unregistered: no node broker" });
    await sweep(h, node, src);
    expect((await loadGrant(before.id)).state).toBe("revoked");
  });
});

describe("failed grants", () => {
  test("a grant that failed after the node's ack is revoked, then recreated on the next sweep", async () => {
    const h = harness();
    nodeBroker(h);
    const node = await freshNode();
    const p = newPrn();
    await insertStation(f, node, { principalId: p });
    const { src } = source({ principals: [access(p, `${RUN}-fa`, [{ resource: "acme/docs", verbs: ["read"] }])] });
    await sweep(h, node, src);
    const before = must((await nodeGrants(node))[0]);
    await rawSql`UPDATE station_forge_api_grants SET state = 'failed', state_reason = 'verify-failed: forbidden' WHERE id = ${before.id}`;

    await sweep(h, node, src);
    expect((await loadGrant(before.id)).state).toBe("revoked");
    await sweep(h, node, src);
    const fresh = must((await nodeGrants(node))[0]);
    expect(fresh.id).not.toBe(before.id);
    expect(fresh.state).toBe("verified");
  });

  test("three failures in a row: no fourth attempt, and it is reported", async () => {
    const h = harness();
    nodeBroker(h);
    h.replies["forge.api.verify"] = () => ({ ok: true, data: { ok: false, reason: "forbidden", isolation: "separate-user" } });
    const node = await freshNode();
    const p = newPrn();
    await insertStation(f, node, { principalId: p });
    const { src } = source({ principals: [access(p, `${RUN}-3x`, [{ resource: "acme/docs", verbs: ["read"] }])] });
    let report: Awaited<ReturnType<typeof sweep>> | undefined;
    for (let i = 0; i < 9; i++) report = await sweep(h, node, src);
    expect(h.minted.length).toBe(3);
    expect(await nodeGrants(node)).toEqual([]);
    expect(report?.principalGrants?.held).toEqual([{ principal: p, nodeId: node, failures: 3 }]);
    const audit = await rawSql`SELECT user_id FROM station_audit WHERE node_id = ${node} AND verb = 'forge.api.reconcile.failing'`;
    expect(audit.map((a) => a.user_id)).toEqual(["system:forge-reconcile"]);
    expect(con.lines.join("\n")).toContain("held revoked");
  });
});

/** A plane principal id (`prn_` and 20 hex), as a stage profile pins it. */
const hexPrn = () => `prn_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
/** A bench stage's stored profile, with only what a seat reads. */
const profileOf = (stationId: string, occupant: string, epoch: number, execution: string, benchNode: string | null) =>
  JSON.stringify({ occupantPrincipalId: occupant, occupancyEpoch: epoch, target: { node_id: benchNode ?? "elsewhere" },
    ...(execution === "remote" ? { executor: { execution, stationId, nodeId: "station-node" } } : {}) });

describe("bench host seats", () => {
  let stageSeq = 0;
  /** A bench stage row as `fleet bench stage add` writes it, with only what a seat reads in its profile (epoch 1, as a new station). */
  async function insertBenchStage(stationId: string, occupant: string, execution: "remote" | "one-shot", benchNode: string | null) {
    const name = `${RUN}-stage-${stageSeq++}`;
    const board = `brd_${RUN}${String(stageSeq).padStart(4, "0")}`;
    const profile = profileOf(stationId, occupant, 1, execution, benchNode);
    await rawSql`
      INSERT INTO bench_stages (tenant_id, name, board_id, station_id, origin, execution, bench_node_id, profile)
      VALUES (${f.tenant}, ${name}, ${board}, ${stationId}, 'fleet', ${execution}, ${benchNode}, ${profile})`;
    return name;
  }

  test("a remote stage's agent gets a grant on the bench node too", async () => {
    const h = harness();
    nodeBroker(h);
    const [home, bench] = [await freshNode(), await freshNode()];
    const p = hexPrn();
    const st = await insertStation(f, home, { principalId: p });
    await insertBenchStage(st.id, p, "remote", bench);
    const { src } = source({ principals: [access(p, `${RUN}-bench`, [{ resource: "acme/*", verbs: ["read"] }, { resource: "acme/widgets", verbs: ["propose"] }])] });
    await sweep(h, home, src);
    await sweep(h, bench, src);
    const [atHome, atBench] = [must((await nodeGrants(home))[0]), must((await nodeGrants(bench))[0])];
    expect(atBench).toMatchObject({ principalId: p, account: `${RUN}-bench`, target: "node-broker", state: "verified",
      repositories: atHome.repositories, preset: atHome.preset, stationIdSnapshot: `node-broker:${bench}:${p}` });
    expect(atHome.stationIdSnapshot).toBe(`node-broker:${home}:${p}`);
    expect(atBench.id).not.toBe(atHome.id);
    const delivered = h.callsOf("forge.api.deliver").filter((c) => c.nodeId === bench);
    expect(delivered.map((c) => field(c.params, "principal"))).toEqual([p]);
    await assertNoLeak(h, bench);
  });

  test("removing the stage revokes only the bench node's grant", async () => {
    const h = harness();
    nodeBroker(h);
    const [home, bench] = [await freshNode(), await freshNode()];
    const p = hexPrn();
    const st = await insertStation(f, home, { principalId: p });
    const stage = await insertBenchStage(st.id, p, "remote", bench);
    const { src } = source({ principals: [access(p, `${RUN}-rm`, [{ resource: "acme/docs", verbs: ["read"] }])] });
    await sweep(h, home, src);
    await sweep(h, bench, src);
    const [atHome, atBench] = [must((await nodeGrants(home))[0]), must((await nodeGrants(bench))[0])];
    await rawSql`DELETE FROM bench_stages WHERE name = ${stage}`;
    h.reset();
    await sweep(h, bench, src);
    await sweep(h, home, src);
    expect((await loadGrant(atBench.id)).state).toBe("revoked");
    expect((await loadGrant(atHome.id)).state).toBe("verified");
    expect(h.minted).toEqual([]);
    expect(h.calls.filter((c) => c.verb === "forge.api.wipe" || c.verb === "forge.api.deliver").every((c) => c.nodeId === bench)).toBe(true);
  });

  test("re-staffing the station revokes the old agent's bench grant; the new one is seated once the stage is refreshed", async () => {
    const h = harness();
    nodeBroker(h);
    const [home, bench] = [await freshNode(), await freshNode()];
    const [p, q] = [hexPrn(), hexPrn()];
    const st = await insertStation(f, home, { principalId: p });
    const stage = await insertBenchStage(st.id, p, "remote", bench);
    const reads = [{ resource: "acme/docs", verbs: ["read"] as AccessVerb[] }];
    const { src } = source({ principals: [access(p, `${RUN}-old`, reads), access(q, `${RUN}-new`, reads)] });
    await sweep(h, bench, src);
    const old = must((await nodeGrants(bench))[0]);
    expect(old.principalId).toBe(p);
    // Re-staffed: a new occupant (the station's occupancy epoch moves with it). The profile still pins the old one.
    await rawSql`UPDATE stations SET principal_id = ${q} WHERE id = ${st.id}`;
    await sweep(h, bench, src);
    expect((await loadGrant(old.id)).state).toBe("revoked");
    expect(await nodeGrants(bench)).toEqual([]);
    // The pinned occupant at another occupancy epoch is not the pinned occupancy either.
    await rawSql`UPDATE stations SET principal_id = ${p}, occupancy_epoch = 7 WHERE id = ${st.id}`;
    await sweep(h, bench, src);
    expect(await nodeGrants(bench)).toEqual([]);
    // Refreshed to the station's occupant and epoch: the new agent is seated on the bench node.
    await rawSql`UPDATE stations SET principal_id = ${q} WHERE id = ${st.id}`;
    const [now] = await rawSql`SELECT occupancy_epoch FROM stations WHERE id = ${st.id}`;
    await rawSql`UPDATE bench_stages SET profile = ${profileOf(st.id, q, Number(now?.occupancy_epoch), "remote", bench)} WHERE name = ${stage}`;
    await sweep(h, bench, src);
    expect((await nodeGrants(bench)).map((r) => r.principalId)).toEqual([q]);
  });

  test("a deleted station seats no one on the bench node", async () => {
    const h = harness();
    nodeBroker(h);
    const [home, bench] = [await freshNode(), await freshNode()];
    const p = hexPrn();
    const st = await insertStation(f, home, { principalId: p });
    await insertBenchStage(st.id, p, "remote", bench);
    const { src } = source({ principals: [access(p, `${RUN}-gone`, [{ resource: "acme/docs", verbs: ["read"] }])] });
    await sweep(h, bench, src);
    const row = must((await nodeGrants(bench))[0]);
    await rawSql`DELETE FROM stations WHERE id = ${st.id}`;
    await sweep(h, bench, src);
    expect((await loadGrant(row.id)).state).toBe("revoked");
  });

  test("a one-shot stage adds no second seat", async () => {
    const h = harness();
    nodeBroker(h);
    const [home, bench] = [await freshNode(), await freshNode()];
    const p = hexPrn();
    const st = await insertStation(f, home, { principalId: p });
    await insertBenchStage(st.id, p, "one-shot", null);
    const { src } = source({ principals: [access(p, `${RUN}-one-shot`, [{ resource: "acme/docs", verbs: ["read"] }])] });
    await sweep(h, home, src);
    await sweep(h, bench, src);
    expect((await nodeGrants(home)).length).toBe(1);
    expect(await nodeGrants(bench)).toEqual([]);
  });

  test("an unregistered bench node broker gets nothing", async () => {
    const h = harness();
    nodeBroker(h, { registered: false });
    const [home, bench] = [await freshNode(), await freshNode()];
    const p = hexPrn();
    const st = await insertStation(f, home, { principalId: p });
    await insertBenchStage(st.id, p, "remote", bench);
    const { src } = source({ principals: [access(p, `${RUN}-unreg`, [{ resource: "acme/docs", verbs: ["read"] }])] });
    await sweep(h, bench, src);
    expect(await nodeGrants(bench)).toEqual([]);
    expect(h.minted).toEqual([]);
    expect(h.callsOf("forge.api.deliver")).toEqual([]);
  });
});
