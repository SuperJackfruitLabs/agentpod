/**
 * The forge API reconcile sweep (spec 2026-10-17-forge-api-access-design, "Reconcile", "Node
 * offline", "Sealed-blob expiry", "Version skew").
 *
 * The guards: it acts through the lifecycle service only, so every step is claim-guarded and
 * idempotent; a rotating row without a blob is VERIFIED (which undoes the rotation), never
 * re-delivered; an expired rotation blob undoes the rotation; superseded and orphan handles are
 * revoked; tokens the provider lists that no row knows are REPORTED, never deleted; one failing
 * grant never stops the sweep; a node without `forge.api` receives no frame; ticks never overlap;
 * timers stop; no token reaches any sink.
 */
process.env.DATABASE_URL =
  process.env.DATABASE_URL || "postgres://agentpod:agentpod-dev-password@localhost:5434/agentpod";
process.env.NODE_ENV = "test";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { db, rawSql } from "../../src/db/drizzle";
import { viewOf } from "../../src/routes/station-forge-api";
import { connectionManager } from "../../src/services/broker/connection-manager";
import {
  createForgeApiGrant,
  createForgeApiGrant as create,
  markGrantsRevoking,
  revokeGrant,
  rotateGrant,
  updateGrantPolicy,
  verifyGrant,
  withGrantClaim,
} from "../../src/services/forge-api/station-forge-api";
import {
  configureForgeApiReconcile,
  createFailureTracker,
  forgeApiReconcileTimerActive,
  runForgeApiReconcile,
  tickForgeApiReconcile,
} from "../../src/services/forge-api/reconcile";
import { forgeSyncSettings } from "../../src/services/forge-sync";
import { ensurePgMigrations } from "../helpers/pg-migrations";
import { createTestUser } from "../helpers/database";
import { forgetPrincipals } from "../helpers/principals";
import { pollUntil } from "../helpers/wait";
import {
  ACK,
  FORGE,
  OFFLINE,
  assertNoLeak,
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
import { BOOTSTRAP_TENANT_ID } from "../../src/db/schema/tenants";

const RUN = `frc${crypto.randomUUID().slice(0, 8)}`;
const OWNER = `test-user-${RUN}`;
const f: Fixture = { run: RUN, owner: OWNER, tenant: "", handles: [], seq: 0 };
let nodeSeq = 0;

/** Each test gets its own node so a sweep scoped to "this node" sees only this test's grants. */
async function freshNode() {
  const id = `node_${RUN}_${nodeSeq++}`;
  await insertNode(f, id);
  return id;
}

/** A node-scoped run: only this test's grants, every node treated as online unless said. */
const run = (h: Harness, nodeId: string, extra: Record<string, unknown> = {}) =>
  runForgeApiReconcile({ ...h.deps, nodeId, isNodeOnline: () => true, failures: createFailureTracker(), ...extra });

async function granted(h: Harness, nodeId: string, opts: { capabilities?: string[] } = {}) {
  const agent = await newAgent(f);
  const st = await insertStation(f, nodeId, { principalId: agent.principalId, capabilities: opts.capabilities });
  h.setLogin(agent.handle);
  const grant = await createForgeApiGrant(h.deps, grantInput(f, st.id));
  return { st, agent, grant, ref: { tenantId: f.tenant, grantId: grant.id } };
}

let con: ReturnType<typeof captureConsole>;
beforeEach(() => {
  con = captureConsole();
});
afterEach(() => {
  con.restore();
  configureForgeApiReconcile(null);
});

beforeAll(async () => {
  await ensurePgMigrations();
  await createTestUser({ id: OWNER, email: `${OWNER}@example.com`, name: "FRC" });
  f.tenant = BOOTSTRAP_TENANT_ID;
});

afterAll(async () => {
  await rawSql`DELETE FROM station_forge_api_grants WHERE station_id_snapshot LIKE ${`station_${RUN}_%`}`;
  await rawSql`DELETE FROM station_audit WHERE user_id = ${OWNER} OR (verb LIKE 'forge.api.reconcile.%' AND params_summary->>'username' LIKE ${`${RUN}%`})`;
  await rawSql`DELETE FROM stations WHERE user_id = ${OWNER}`;
  await rawSql`DELETE FROM nodes WHERE user_id = ${OWNER}`;
  await forgetPrincipals({ handles: f.handles });
});

describe("revoking grants", () => {
  test("reconcile revokes at the provider and then wipes on node reconnect", async () => {
    const h = harness();
    const node = await freshNode();
    const { grant, ref } = await granted(h, node);
    // Node offline: the provider side completes, the wipe is queued.
    h.replies["forge.api.revoke"] = () => OFFLINE;
    await rawSql`UPDATE station_forge_api_grants SET state = 'revoking', state_reason = 'provider-pending; wipe-pending; cause: unassigned' WHERE id = ${grant.id}`;
    h.reset();

    await run(h, node, { isNodeOnline: () => false });
    let row = await loadGrant(grant.id);
    expect(h.revoked.map((r) => r.name)).toEqual([grant.tokenHandle!.name]);
    expect(row.state).toBe("revoking");
    expect(row.stateReason).toStartWith("wipe-pending");

    // The node reconnects: the wipe goes out and the grant is a tombstone. The provider is not asked again.
    h.replies["forge.api.revoke"] = () => ({ ok: true, data: { removed: true } });
    h.reset();
    configureForgeApiReconcile({ ...h.deps, isNodeOnline: () => true, failures: createFailureTracker() }, { schedule: false });
    connectionManager.register(node, () => undefined);
    try {
      row = await pollUntil(async () => {
        const r = await loadGrant(grant.id);
        return r.state === "revoked" ? r : null;
      });
    } finally {
      connectionManager.unregister(node);
    }
    expect(h.callsOf("forge.api.revoke").map((c) => (c.params as { grantId: string }).grantId)).toEqual([grant.id]);
    expect(h.revoked).toEqual([]);
    expect(row.stateReason).toBeNull();
    await assertNoLeak(h, f, con.lines);
    void ref;
  });

  test("a node without forge.api gets no frame; its wipe stays wipe-pending", async () => {
    const h = harness();
    const node = await freshNode();
    const { st, grant } = await granted(h, node);
    await rawSql`UPDATE stations SET capabilities = '["acp"]'::jsonb WHERE id = ${st.id}`;
    await rawSql`UPDATE station_forge_api_grants SET state = 'revoking', state_reason = 'provider-pending; wipe-pending' WHERE id = ${grant.id}`;
    h.reset();

    const report = await run(h, node);
    const row = await loadGrant(grant.id);
    expect(h.calls).toEqual([]);
    expect(h.revoked.length).toBe(1);
    expect(row.state).toBe("revoking");
    expect(row.stateReason).toContain("wipe-pending");
    expect(row.stateReason).toContain("forge.api");
    void report;
  });
});

describe("delivery retries", () => {
  test("provisioned grant with a live blob is re-sent once the node is back, without a re-mint", async () => {
    const h = harness();
    const node = await freshNode();
    h.replies["forge.api.deliver"] = () => OFFLINE;
    const { grant } = await granted(h, node);
    expect(grant.state).toBe("provisioned");
    h.replies["forge.api.deliver"] = () => ACK;
    h.reset();

    await run(h, node);
    const row = await loadGrant(grant.id);
    expect(row.state).toBe("delivered");
    expect(row.generation).toBe(grant.generation);
    expect(h.minted).toEqual([]);
    expect(h.callsOf("forge.api.deliver").length).toBe(1);
  });

  test("an offline node is skipped, not retried into a failure", async () => {
    const h = harness();
    const node = await freshNode();
    h.replies["forge.api.deliver"] = () => OFFLINE;
    const { grant } = await granted(h, node);
    h.reset();
    const report = await run(h, node, { isNodeOnline: () => false });
    expect(h.calls).toEqual([]);
    expect(report.skipped).toContainEqual({ grantId: grant.id, why: "node-offline" });
  });

  test("expired sealed blob → revoke + re-mint generation+1", async () => {
    const h = harness();
    const node = await freshNode();
    h.replies["forge.api.deliver"] = () => OFFLINE;
    const { grant } = await granted(h, node);
    await rawSql`UPDATE station_forge_api_grants SET sealed_expires_at = now() - interval '1 minute' WHERE id = ${grant.id}`;
    h.replies["forge.api.deliver"] = () => ACK;
    h.reset();

    await run(h, node);
    const row = await loadGrant(grant.id);
    expect(h.revoked.map((r) => r.name)).toEqual([grant.tokenHandle!.name]);
    expect(h.minted.length).toBe(1);
    expect(row.generation).toBe(grant.generation + 1);
    expect(row.tokenHandle!.name).not.toBe(grant.tokenHandle!.name);
    expect(row.state).toBe("delivered");
    await assertNoLeak(h, f, con.lines);
  });

  test("a no-capability node is skipped and reported", async () => {
    const h = harness();
    const node = await freshNode();
    h.replies["forge.api.deliver"] = () => OFFLINE;
    const { st, grant } = await granted(h, node);
    await rawSql`UPDATE stations SET capabilities = '["acp"]'::jsonb WHERE id = ${st.id}`;
    h.reset();
    const report = await run(h, node);
    expect(h.calls).toEqual([]);
    expect(report.skipped).toContainEqual({ grantId: grant.id, why: "node-lacks-forge.api" });
    expect((await loadGrant(grant.id)).state).toBe("provisioned");
  });

  test("policy-pending is re-sent on reconnect", async () => {
    const h = harness();
    const node = await freshNode();
    const { grant } = await granted(h, node);
    await rawSql`UPDATE station_forge_api_grants SET state_reason = 'policy-pending: node offline', preset = 'issues', policy_pending_since = now(), same_user_ack_at = now(), same_user_ack_by = 'op' WHERE id = ${grant.id}`;
    h.reset();
    await run(h, node);
    const frames = h.callsOf("forge.api.policy");
    expect(frames.length).toBe(1);
    expect((frames[0]!.params as { preset: string }).preset).toBe("issues");
    expect((await loadGrant(grant.id)).stateReason).toBeNull();
  });
});

describe("rotations", () => {
  test("rotating crash (i): no blob, no ack → verifyGrant undoes the rotation; nothing is delivered", async () => {
    const h = harness();
    const node = await freshNode();
    const { grant } = await granted(h, node);
    const g1 = grant.tokenHandle!.name;
    const g2 = `agentpod-${grant.id}-g${grant.generation + 1}`;
    const handle = {
      name: g2,
      previous: { ...grant.tokenHandle!, disposition: "live-until-verified", generation: grant.generation, deliveredAt: grant.deliveredAt!.toISOString() },
    };
    await rawSql`UPDATE station_forge_api_grants SET token_handle = ${JSON.stringify(handle)}::jsonb, generation = ${grant.generation + 1}, delivered_at = NULL, state_reason = 'rotation-pending: minting' WHERE id = ${grant.id}`;
    h.reset();

    await run(h, node);
    const row = await loadGrant(grant.id);
    expect(h.callsOf("forge.api.deliver")).toEqual([]);
    expect(row.tokenHandle!.name).toBe(g1);
    expect(row.tokenHandle!.previous).toBeUndefined();
    expect(row.generation).toBe(grant.generation);
    expect(row.stateReason).toStartWith("rotation-failed");
    expect(h.revoked.map((r) => r.name)).toEqual([g2]);
  });

  test("rotating (ii): a live unacknowledged blob is re-sent, verified, and the old token revoked", async () => {
    const h = harness();
    const node = await freshNode();
    const { grant, ref } = await granted(h, node);
    h.replies["forge.api.deliver"] = () => OFFLINE;
    const pending = await rotateGrant(h.deps, ref);
    expect(pending.sealedBlob).not.toBeNull();
    h.replies["forge.api.deliver"] = () => ACK;
    h.reset();

    await run(h, node);
    const row = await loadGrant(grant.id);
    expect(row.state).toBe("verified");
    expect(row.tokenHandle!.previous).toBeUndefined();
    expect(h.revoked.map((r) => r.name)).toEqual([grant.tokenHandle!.name]);
    await assertNoLeak(h, f, con.lines);
  });

  test("rotating with an expired blob and no ack → the rotation is undone (n+1 revoked, n restored)", async () => {
    const h = harness();
    const node = await freshNode();
    const { grant, ref } = await granted(h, node);
    h.replies["forge.api.deliver"] = () => OFFLINE;
    const pending = await rotateGrant(h.deps, ref);
    await rawSql`UPDATE station_forge_api_grants SET sealed_expires_at = now() - interval '1 minute' WHERE id = ${grant.id}`;
    h.reset();

    await run(h, node, { isNodeOnline: () => false });
    const row = await loadGrant(grant.id);
    expect(h.revoked.map((r) => r.name)).toEqual([pending.tokenHandle!.name]);
    expect(row.tokenHandle!.name).toBe(grant.tokenHandle!.name);
    expect(row.tokenHandle!.previous).toBeUndefined();
    expect(row.generation).toBe(grant.generation);
    expect(row.sealedBlob).toBeNull();
    expect(row.stateReason).toStartWith("rotation-failed");
    expect(row.stateReason).toContain("verify-pending");
  });

  for (const outcome of ["ok", "wrong-identity"] as const) {
    test(`after an expired-rotation undo the next sweep verifies once (${outcome})`, async () => {
      const h = harness();
      const node = await freshNode();
      const { agent, grant, ref } = await granted(h, node);
      h.replies["forge.api.deliver"] = () => OFFLINE;
      await rotateGrant(h.deps, ref);
      await rawSql`UPDATE station_forge_api_grants SET sealed_expires_at = now() - interval '1 minute' WHERE id = ${grant.id}`;
      await run(h, node, { isNodeOnline: () => false });
      expect((await loadGrant(grant.id)).stateReason).toContain("verify-pending");
      h.reset();
      if (outcome === "wrong-identity") h.setLogin("someone-else");
      else h.setLogin(agent.handle);

      await run(h, node);
      const row = await loadGrant(grant.id);
      expect(h.callsOf("forge.api.verify").length).toBe(1);
      if (outcome === "ok") {
        expect(row.state).toBe("verified");
        expect(row.stateReason).toBeNull();
      } else {
        expect(row.state).toBe("failed");
        expect(row.stateReason).toContain("wrong-identity");
      }
      // Once only: a further sweep does not verify again.
      h.reset();
      await run(h, node);
      expect(h.callsOf("forge.api.verify").length).toBe(0);
    });
  }

  test("verify-pending is a lifecycle reason: a policy change does not overwrite it", async () => {
    const h = harness();
    const node = await freshNode();
    const { grant, ref } = await granted(h, node);
    await rawSql`UPDATE station_forge_api_grants SET state_reason = 'rotation-failed: expired; verify-pending' WHERE id = ${grant.id}`;
    await updateGrantPolicy(h.deps, { ...ref, preset: "issues", rules: [], allowGraphql: false, acknowledgeSameUser: true });
    expect((await loadGrant(grant.id)).stateReason).toBe("rotation-failed: expired; verify-pending");
  });

  test("a previous with disposition revoke and an orphan handle are revoked and cleared", async () => {
    const h = harness();
    const node = await freshNode();
    const { grant, ref } = await granted(h, node);
    expect((await verifyGrant(h.deps, ref)).outcome).toBe("verified");
    const cur = grant.tokenHandle!;
    const handle = { ...cur, previous: { name: "agentpod-old-g0", disposition: "revoke" }, orphan: { name: "agentpod-orphan-g9" } };
    await rawSql`UPDATE station_forge_api_grants SET token_handle = ${JSON.stringify(handle)}::jsonb, state_reason = 'previous-revoke-pending: HTTP 503' WHERE id = ${grant.id}`;
    h.reset();

    await run(h, node, { isNodeOnline: () => false });
    const row = await loadGrant(grant.id);
    expect(h.revoked.map((r) => r.name).sort()).toEqual(["agentpod-old-g0", "agentpod-orphan-g9"]);
    expect(row.tokenHandle).toEqual(cur);
    expect(row.state).toBe("verified");
    expect(row.stateReason).toBeNull();
  });
});

describe("orphan scan", () => {
  test("a token whose id matches a recorded handle is accounted for even under another name", async () => {
    const h = harness();
    const node = await freshNode();
    const { agent, grant } = await granted(h, node);
    const id = grant.tokenHandle!.id!;
    const listTokens = async () => [{ id, name: `agentpod-renamed-${RUN}` }];
    const report = await runForgeApiReconcile({
      ...h.deps,
      providers: () => ({ ...h.provider, listTokens }),
      isNodeOnline: () => false,
      failures: createFailureTracker(),
    });
    expect(report.orphans.filter((o) => o.account === agent.handle)).toEqual([]);
  });

  test("a provider that cannot list tokens is reported, not silently skipped", async () => {
    const h = harness();
    const node = await freshNode();
    const { agent } = await granted(h, node);
    const { listTokens: _l, ...noList } = h.provider;
    const report = await runForgeApiReconcile({
      ...h.deps,
      providers: () => noList,
      isNodeOnline: () => false,
      failures: createFailureTracker(),
    });
    expect(report.orphanScanUnsupported).toContainEqual({ provider: "forgejo", instance: FORGE, account: agent.handle });
  });

  test("orphan token found by name prefix is reported and NOT deleted", async () => {
    const h = harness();
    const node = await freshNode();
    const { agent, grant } = await granted(h, node);
    const ghost = `agentpod-fag_ghost${RUN}-g1`;
    h.tokens.set(agent.handle, [grant.tokenHandle!.name, ghost, "someone-elses-token"]);
    h.reset();

    const report = await runForgeApiReconcile({ ...h.deps, isNodeOnline: () => true, failures: createFailureTracker() });
    const mine = report.orphans.filter((o) => o.account === agent.handle);
    expect(mine).toEqual([{ provider: "forgejo", instance: grant.instance, account: agent.handle, name: ghost }]);
    expect(h.revoked.map((r) => r.name)).not.toContain(ghost);
    expect(h.tokens.get(agent.handle)).toContain(ghost);
    const audit = await rawSql`SELECT params_summary FROM station_audit WHERE verb = 'forge.api.reconcile.orphan' AND params_summary->>'key' = ${ghost}`;
    expect(audit.length).toBe(1);
    expect(audit[0]!.params_summary).toMatchObject({ provider: "forgejo", username: agent.handle, key: ghost });
  });
});

describe("robustness", () => {
  test("one failing grant doesn't abort the sweep", async () => {
    const h = harness();
    const node = await freshNode();
    h.replies["forge.api.deliver"] = () => OFFLINE;
    const bad = await granted(h, node);
    const good = await granted(h, node);
    await rawSql`UPDATE station_forge_api_grants SET sealed_expires_at = now() - interval '1 minute' WHERE id = ${bad.grant.id}`;
    await rawSql`UPDATE station_forge_api_grants SET state = 'revoking', state_reason = 'provider-pending; wipe-pending', sealed_blob = NULL, sealed_expires_at = NULL WHERE id = ${good.grant.id}`;
    // The bad grant's station key cannot be fetched, so its re-mint throws.
    h.replies["forge.api.status"] = () => ({ ok: false, error: "station exploded" });
    h.replies["forge.api.deliver"] = () => ACK;
    h.reset();

    const report = await run(h, node);
    expect((await loadGrant(good.grant.id)).state).toBe("revoked");
    expect(report.errors.map((e) => e.grantId)).toEqual([bad.grant.id]);
    expect(report.errors[0]!.error).toContain("station-key-unavailable");
    await assertNoLeak(h, f, con.lines, [report]);
  });

  test("a grant failing the same way three sweeps in a row is written to the audit log once", async () => {
    const h = harness();
    const node = await freshNode();
    const { grant } = await granted(h, node);
    await rawSql`UPDATE station_forge_api_grants SET state = 'revoking', state_reason = 'provider-pending; wipe-pending' WHERE id = ${grant.id}`;
    h.failRevoke.all = true;
    const failures = createFailureTracker();
    const reports = [];
    for (let i = 0; i < 4; i++) reports.push(await run(h, node, { failures }));
    expect(reports.map((r) => r.repeatedFailures.includes(grant.id))).toEqual([false, false, true, true]);
    const audit = await rawSql`SELECT params_summary FROM station_audit WHERE verb = 'forge.api.reconcile.failing' AND params_summary->>'grantId' = ${grant.id}`;
    expect(audit.length).toBe(1);
  });

  test("claim grant-busy is skipped and reported", async () => {
    const h = harness();
    const node = await freshNode();
    const { grant } = await granted(h, node);
    await rawSql`UPDATE station_forge_api_grants SET state = 'revoking', state_reason = 'provider-pending; wipe-pending' WHERE id = ${grant.id}`;
    h.reset();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const holder = withGrantClaim(f.tenant, grant.id, async () => {
      entered();
      await held;
    });
    await inside;
    try {
      const report = await run(h, node);
      expect(report.skipped).toContainEqual({ grantId: grant.id, why: "grant-busy" });
      expect(h.revoked).toEqual([]);
      expect((await loadGrant(grant.id)).state).toBe("revoking");
    } finally {
      release();
      await holder;
    }
  });
});

describe("scheduling", () => {
  test("overlap guard: a tick while one runs is skipped", async () => {
    const h = harness();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const inFirst = new Promise<void>((r) => (started = r));
    const slow = { ...h.provider, listTokens: async () => { started(); await gate; return []; } };
    const node = await freshNode();
    await granted(h, node);
    configureForgeApiReconcile({ ...h.deps, providers: () => slow, isNodeOnline: () => false, failures: createFailureTracker() }, { schedule: false });

    const first = tickForgeApiReconcile();
    await inFirst;
    const second = await tickForgeApiReconcile();
    expect(second).toBeNull();
    release();
    expect(await first).not.toBeNull();
  });

  test("timers cleaned up: start schedules an unref'd interval, stop clears it", () => {
    const h = harness();
    expect(forgeApiReconcileTimerActive()).toBe(false);
    configureForgeApiReconcile(h.deps, { intervalMs: 60_000 });
    expect(forgeApiReconcileTimerActive()).toBe(true);
    configureForgeApiReconcile(null);
    expect(forgeApiReconcileTimerActive()).toBe(false);
  });

  test("hook parity: onNodeOnline reconciles only that node's grants and never throws into registration", async () => {
    const h = harness();
    const nodeA = await freshNode();
    const nodeB = await freshNode();
    const a = await granted(h, nodeA);
    const b = await granted(h, nodeB);
    for (const x of [a, b]) {
      await rawSql`UPDATE station_forge_api_grants SET state = 'revoking', state_reason = 'provider-pending; wipe-pending' WHERE id = ${x.grant.id}`;
    }
    configureForgeApiReconcile({ ...h.deps, isNodeOnline: () => true, failures: createFailureTracker() }, { schedule: false });
    connectionManager.register(nodeA, () => undefined);
    try {
      await pollUntil(async () => ((await loadGrant(a.grant.id)).state === "revoked" ? true : null));
    } finally {
      connectionManager.unregister(nodeA);
    }
    expect((await loadGrant(b.grant.id)).state).toBe("revoking");

    // A sweep that throws is logged, not thrown into the node's registration.
    const broken = { select: () => { throw new Error("boom"); } } as unknown as typeof h.deps.db;
    configureForgeApiReconcile({ ...h.deps, db: broken, failures: createFailureTracker() }, { schedule: false });
    expect(() => connectionManager.register(nodeB, () => undefined)).not.toThrow();
    connectionManager.unregister(nodeB);
    await pollUntil(() => con.lines.some((l) => l.includes("forge api reconcile failed")));
    await revokeGrant(h.deps, b.ref);
  });
});

describe("final review fixes", () => {
  test("a grant that failed delivery becomes delivered when a retry is acknowledged", async () => {
    const h = harness();
    const node = await freshNode();
    h.replies["forge.api.deliver"] = () => ({ ok: false, error: "unknown verb: forge.api.deliver" });
    const { grant } = await granted(h, node);
    expect(grant.state).toBe("failed");
    expect(grant.sealedBlob).not.toBeNull();
    h.replies["forge.api.deliver"] = () => ACK;
    const failures = createFailureTracker();
    for (let i = 0; i < 3; i++) await run(h, node, { failures });
    const row = await loadGrant(grant.id);
    expect(row.state).toBe("delivered");
    expect(row.sealedBlob).toBeNull();
    expect(h.secrets.length).toBe(1);
    expect(h.callsOf("forge.api.deliver").length).toBe(2);
    const audit = await rawSql`SELECT 1 FROM station_audit WHERE verb = 'forge.api.reconcile.failing' AND params_summary->>'grantId' = ${grant.id}`;
    expect(audit.length).toBe(0);
    await assertNoLeak(h, f, con.lines);
  });

  test("an unconfirmed policy change is retried even when the row carries a lifecycle reason", async () => {
    const h = harness();
    const node = await freshNode();
    const agent = await newAgent(f);
    const st = await insertStation(f, node, { principalId: agent.principalId });
    const grant = await create(h.deps, { ...grantInput(f, st.id, { preset: "issues" }), acknowledgeSameUser: true });
    await rawSql`UPDATE station_forge_api_grants SET state_reason = 'rotation-failed: earlier' WHERE id = ${grant.id}`;
    h.replies["forge.api.policy"] = () => OFFLINE;
    const out = await updateGrantPolicy(h.deps, { tenantId: f.tenant, grantId: grant.id, preset: "read", rules: [], allowGraphql: false });
    expect(out.outcome).toBe("policy-pending");
    let row = await loadGrant(grant.id);
    expect(row.policyPendingSince).not.toBeNull();
    expect(row.stateReason).toBe("rotation-failed: earlier");
    expect(viewOf(row)).toMatchObject({ policyPending: true });
    expect(Object.keys(viewOf(row))).not.toContain("policyPendingSince");

    h.replies["forge.api.policy"] = () => ({ ok: true, data: { ok: true } });
    h.reset();
    await run(h, node);
    const frames = h.callsOf("forge.api.policy");
    expect(frames.length).toBe(1);
    expect((frames[0]!.params as { preset: string }).preset).toBe("read");
    row = await loadGrant(grant.id);
    expect(row.policyPendingSince).toBeNull();
    expect(row.stateReason).toBe("rotation-failed: earlier");
    expect(viewOf(row)).toMatchObject({ policyPending: false });
  });

  test("supplied grants awaiting a credential are reported, and revoke without an operator confirmation", async () => {
    const h = harness();
    const node = await freshNode();
    const st = await insertStation(f, node);
    const a = await create(h.deps, grantInput(f, st.id, { mode: "supplied", expectedLogin: `${RUN}-bot` }));
    expect(a.state).toBe("authorised");
    const report = await run(h, node);
    expect(report.awaitingCredential).toContain(a.id);
    expect(report.actions.filter((x) => x.grantId === a.id)).toEqual([]);

    h.reset();
    const out = await revokeGrant(h.deps, { tenantId: f.tenant, grantId: a.id });
    expect(out.outcome).toBe("revoked");
    expect(h.calls).toEqual([]);

    // The same through an occupancy change and the sweep.
    const st2 = await insertStation(f, node);
    const b = await create(h.deps, grantInput(f, st2.id, { mode: "supplied", expectedLogin: `${RUN}-bot2` }));
    await db.transaction((tx) => markGrantsRevoking(tx, { tenantId: f.tenant, stationId: st2.id, cause: "unassigned" }));
    await run(h, node);
    expect((await loadGrant(b.id)).state).toBe("revoked");
  });

  test("a grant request that meets a revoking grant says revocation is in progress", async () => {
    const h = harness();
    const node = await freshNode();
    const { st, grant } = await granted(h, node);
    await rawSql`UPDATE station_forge_api_grants SET state = 'revoking', state_reason = 'provider-pending; wipe-pending' WHERE id = ${grant.id}`;
    const err = await create(h.deps, grantInput(f, st.id)).catch((e) => e);
    expect(err?.code).toBe("grant-revoking");
    expect(String(err?.message)).toContain("revocation is in progress");
  });
});

describe("unbrokered stations are not re-verified every sweep", () => {
  test("a rotating row whose verify was unbrokered within 30 min is not re-verified by the sweep", async () => {
    const h = harness();
    const node = await freshNode();
    const { grant } = await granted(h, node);
    const handle = { name: `agentpod-${grant.id}-g9`, previous: { ...grant.tokenHandle!, disposition: "live-until-verified", generation: 1, deliveredAt: null } };
    await rawSql`UPDATE station_forge_api_grants SET token_handle = ${JSON.stringify(handle)}::jsonb, state_reason = 'coverage-incomplete: unwired', updated_at = now() WHERE id = ${grant.id}`;
    h.reset();
    await run(h, node);
    expect(h.callsOf("forge.api.verify")).toEqual([]);
  });
});

describe("same-user refusals are not retried by the sweep", () => {
  test("a grant refused for want of the acknowledgement is left alone until one is recorded", async () => {
    const h = harness();
    const node = await freshNode();
    const agent = await newAgent(f);
    const st = await insertStation(f, node, { principalId: agent.principalId });
    h.replies["forge.api.status"] = () => ({ ok: true, data: { grants: [{ grantId: "x", present: true, isolation: "separate-user" }], publicKey: "stk-handover-v1:" + "A".repeat(43) } });
    const grant = await create(h.deps, grantInput(f, st.id, { preset: "issues" }));
    expect(grant.state).toBe("failed");
    expect(grant.stateReason).toStartWith("same-user-acknowledgement-required");
    h.reset();
    for (let i = 0; i < 2; i++) await run(h, node);
    expect(h.minted).toEqual([]);
    expect(h.callsOf("forge.api.deliver")).toEqual([]);
  });
});

/** A plane that records who asked, then fails, so neither pass changes anything. */
const recordingPlane = (order: string[], who: string) => () => ({
  listPrincipals: async (): Promise<never> => {
    order.push(who);
    throw new Error("org plane: listing principals failed (HTTP 503).");
  },
  accessGrants: async (): Promise<never> => {
    throw new Error("unreachable");
  },
});

/** Both passes wired to recording planes. */
const wiring = (order: string[]) => ({
  forgeSync: {
    vars: { FORGE_SYNC_AUTO: "1" },
    forge: { baseUrl: FORGE, adminToken: "admin-token-not-a-secret" },
    settings: forgeSyncSettings({ FORGE_SYNC_ORG: "acme", FORGE_SYNC_SHARED_IDENTITY: "suite-bot", FORGE_SYNC_PROTECTED: "boss" }),
    plane: recordingPlane(order, "forge-sync"),
    auditTenant: async () => null,
  },
  principalGrants: {
    instance: FORGE,
    plane: recordingPlane(order, "principal-grants"),
    repos: async () => [],
    ensureAccount: async () => undefined,
  },
});

describe("the automatic forge sync runs first, on full sweeps only", () => {
  test("a full sweep syncs the forge teams before the per-principal pass", async () => {
    const h = harness();
    const order: string[] = [];
    const report = await runForgeApiReconcile({ ...h.deps, isNodeOnline: () => false, failures: createFailureTracker(), ...wiring(order) });
    expect(order).toEqual(["forge-sync", "principal-grants"]);
    expect(report.forgeSync).toEqual({ applied: false, reason: "read-failed", hash: null });
  });

  test("a node's reconnect does not sync the forge", async () => {
    const h = harness();
    const order: string[] = [];
    const report = await run(h, await freshNode(), wiring(order));
    expect(order).toEqual(["principal-grants"]);
    expect(report.forgeSync).toBeUndefined();
  });
});
