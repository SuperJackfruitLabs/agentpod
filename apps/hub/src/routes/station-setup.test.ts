process.env.DATABASE_URL =
  process.env.DATABASE_URL ||
  "postgres://agentpod:agentpod-dev-password@localhost:5434/agentpod";
process.env.NODE_ENV = "test";
import { test, expect, beforeAll, afterAll } from "bun:test";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { ensurePgMigrations } from "../../tests/helpers/pg-migrations";
import { createTestUser, deleteTestUsers, deleteTestUser } from "../../tests/helpers/database";
import { db, rawSql } from "../db/drizzle";
import { stations } from "../db/schema/stations";
import { BOOTSTRAP_TENANT_ID } from "../db/schema/tenants";
import { createPrincipal } from "../../tests/helpers/principals";
import { mintEnrollmentToken, enrollNode } from "../services/nodes/enrollment";
// Workspace authority spec: these routes are a workspace admin's. This file's "admin" fixture
// (createTestUser role: "admin", a hub_operators seat) stands for one here; the real token path
// is tests/integration/workspace-authority.test.ts.
import { workspaceAdminMiddleware as adminMiddleware } from "../auth/workspace-authority";
import { isUserAdmin } from "../models/admin-users";
import { agentsAdminRouter } from "./agents-admin";
import { onProvisionStation } from "../services/stations/hooks";
import { setOrgPlaneForTests, TEST_PLANE } from "../auth/org-plane/config";
import {
  OrgPlaneError,
  setOrgPlaneClientForTests,
  type OrgPlaneClient,
  type PlaneGrant,
  type PlanePrincipal,
} from "../auth/org-plane/client";
import {
  setPrincipalDirectoryForTests,
  type PrincipalDirectory,
} from "../auth/org-plane/directory";
import { hubOperators } from "../db/schema/operators";
import { setGrant } from "../auth/org-plane/grants";
import { fakePlane as runPlane } from "../../tests/helpers/fake-plane";
import { forgetPrincipals } from "../../tests/helpers/principals";
const run = crypto.randomUUID().slice(0, 8);
/** An AuthUser.id is the human's prn_ (contract §2). */
const actor = `prn_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
/** The caller the custom planes below know; a different person from `actor`. */
const planeActor = `prn_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
/** An operator whose id is not a principal's — a pre-cutover id nothing mapped. */
const unmappedActor = `setup-admin-${run}`;
let nodeId: string;
let operatorId: string;
function app(userId = actor, tenantId = BOOTSTRAP_TENANT_ID) {
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("user", {
      id: userId,
      authType: "org_plane",
      tenantId,
      workspaceRole: (await isUserAdmin(userId)) ? "admin" : "member",
    });
    await next();
  });
  a.use("*", adminMiddleware);
  return a.route("/", agentsAdminRouter);
}
const request = (id: string, body: unknown, userId = actor) =>
  app(userId).request(`/stations/${id}/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
async function station(owner = actor) {
  const id = `setup-st-${crypto.randomUUID()}`;
  await db.insert(stations).values({
    id,
    userId: owner,
    tenantId: BOOTSTRAP_TENANT_ID,
    nodeId,
    harness: "codex",
    stationKey: id,
    kind: "leaf",
    displayName: "Test",
    capabilities: [],
  });
  return id;
}
const input = () => ({
  requestId: crypto.randomUUID(),
  agent: {
    kind: "new",
    handle: `setup-${run}-${crypto.randomUUID().slice(0, 8)}`,
    displayName: "Test agent",
  },
  dispatch: "me",
});
beforeAll(async () => {
  await ensurePgMigrations();
  // Admin is a seat in hub_operators (decision D4): `role: "admin"` takes one.
  await createTestUser({ id: actor, role: "admin" });
  await createTestUser({ id: `setup-user-${run}` });
  await createTestUser({ id: planeActor, role: "admin" });
  await createTestUser({ id: unmappedActor, role: "admin" });
  await db.insert(hubOperators).values([{ principalId: planeActor }, { principalId: actor }]).onConflictDoNothing();
  // The operator IS the caller: an account id is the human's principal (contract §2).
  operatorId = actor;
  await setGrant(operatorId, { mayDispatch: ["prn_00000000000000000099"], mayGrantReach: true, scopes: [] });
  const { token } = await mintEnrollmentToken(actor, BOOTSTRAP_TENANT_ID);
  ({ nodeId } = await enrollNode(token, {
    hostname: "setup-test",
    os: "linux",
    arch: "amd64",
    cpuCount: 1,
  }));
});
afterAll(async () => {
  onProvisionStation(null);
  await rawSql`DELETE FROM nodes WHERE id=${nodeId}`;
  await forgetPrincipals({ handleLike: `setup-${run}-%` });
  await deleteTestUsers([actor, `setup-user-${run}`, planeActor, unmappedActor]);
});
test("setup creates and assigns once; response-loss retry never regrants revoked access", async () => {
  const id = await station(),
    body = input();
  const first = await request(id, body);
  expect(first.status).toBe(200);
  const result = (await first.json()) as { principalId: string };
  expect(result.principalId).toMatch(/^prn_[a-f0-9]{20}$/);
  const grant = runPlane.principals.get(operatorId)!.grant!;
  expect(grant.mayDispatch).toContain(result.principalId);
  expect(grant.mayDispatch).toContain("prn_00000000000000000099");
  expect(grant.mayGrantReach).toBe(true);
  await setGrant(operatorId, { mayDispatch: [], mayGrantReach: true });
  const retry = await request(id, body);
  expect(retry.status).toBe(200);
  expect(((await retry.json()) as { principalId: string }).principalId).toBe(
    result.principalId,
  );
  expect(runPlane.principals.get(operatorId)!.grant!.mayDispatch).toEqual([]);
  expect((await request(id, { ...body, dispatch: "none" })).status).toBe(409);
});
test("occupied station refuses setup without minting a second identity", async () => {
  const id = await station();
  expect((await request(id, input())).status).toBe(200);
  const second = input();
  expect((await request(id, second)).status).toBe(409);
  expect([...runPlane.principals.values()].filter((p) => p.handle === second.agent.handle)).toHaveLength(0);
});
test("existing assigned agents cannot be moved by setup", async () => {
  const id = await station();
  const res = await request(id, input());
  const { principalId } = (await res.json()) as {
    principalId: string;
    matrix: { status: string };
  };
  const other = await station();
  expect(
    (
      await request(other, {
        requestId: crypto.randomUUID(),
        agent: { kind: "existing", principalId },
        dispatch: "none",
      })
    ).status,
  ).toBe(409);
});
test("setup is admin-only and owner-scoped", async () => {
  const id = await station();
  expect((await request(id, input(), `setup-user-${run}`)).status).toBe(403);
  expect((await request("missing", input())).status).toBe(404);
});
test("Matrix failure leaves assignment and exposes a retry without changing identity", async () => {
  onProvisionStation(async () => {
    throw new Error("homeserver unavailable");
  }, "matrix.example");
  const id = await station(),
    body = input();
  const res = await request(id, body);
  expect(res.status).toBe(200);
  const result = (await res.json()) as {
    principalId: string;
    matrix: { status: string };
  };
  expect(result.matrix.status).toBe("failed");
  onProvisionStation(async () => {}, "matrix.example");
  const retry = await app().request(`/stations/${id}/setup/matrix`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ principalId: result.principalId }),
  });
  expect(retry.status).toBe(200);
  const [row] = await db.select().from(stations).where(eq(stations.id, id));
  expect(row!.principalId).toBe(result.principalId);
  onProvisionStation(null);
});

test("invalid handles and non-agent identities are refused", async () => {
  const id = await station();
  expect(
    (
      await request(id, {
        ...input(),
        agent: { kind: "new", handle: "Upper Case", displayName: "Bad" },
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await request(id, {
        ...input(),
        agent: { kind: "existing", principalId: operatorId },
      })
    ).status,
  ).toBe(404);
  const [row] = await db.select().from(stations).where(eq(stations.id, id));
  expect(row!.principalId).toBeNull();
});
test("existing unassigned identity does not gain dispatchers without consent", async () => {
  const existing = await createPrincipal({
    kind: "agent",
    handle: `setup-${run}-spare`,
  });
  const before = structuredClone(runPlane.principals.get(operatorId)!.grant);
  expect(
    (
      await request(await station(), {
        requestId: crypto.randomUUID(),
        agent: { kind: "existing", principalId: existing },
        dispatch: "none",
      })
    ).status,
  ).toBe(200);
  expect(runPlane.principals.get(operatorId)!.grant).toEqual(before);
});
test("suspended agents are neither offered nor assigned", async () => {
  const existing = await createPrincipal({
    kind: "agent",
    handle: `setup-${run}-suspended`,
  });
  await runPlane.suspend(existing);
  const options = (await (
    await app().request("/station-setup/options")
  ).json()) as { agents: { id: string }[] };
  expect(options.agents.some((a) => a.id === existing)).toBe(false);
  expect(
    (
      await request(await station(), {
        requestId: crypto.randomUUID(),
        agent: { kind: "existing", principalId: existing },
        dispatch: "none",
      })
    ).status,
  ).toBe(403);
});
test("Matrix failure survives reload; a no-op provisioner does not prove a room exists", async () => {
  onProvisionStation(async () => {
    throw new Error("offline");
  }, "matrix.example");
  const id = await station();
  const first = (await (await request(id, input())).json()) as {
    principalId: string;
  };
  const status = (await (
    await app().request(`/stations/${id}/setup`)
  ).json()) as { matrix: { status: string } };
  expect(status.matrix.status).toBe("failed");
  onProvisionStation(async () => {}, "matrix.example");
  const retry = await app().request(`/stations/${id}/setup/matrix`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ principalId: first.principalId }),
  });
  expect(
    ((await retry.json()) as { matrix: { status: string } }).matrix.status,
  ).toBe("pending");
  onProvisionStation(null);
});

test("setup endpoints reject a mismatched tenant, and answer another admin of the workspace", async () => {
  const id = await station();
  const stranger = `setup-other-admin-${run}`;
  await createTestUser({ id: stranger, role: "admin" });
  try {
    // The station is the workspace's (W4): another admin of it reads its setup.
    expect((await app(stranger).request(`/stations/${id}/setup`)).status).toBe(200);
    for (const client of [app(actor, "fleet_99999999999999999999")]) {
      expect((await client.request(`/stations/${id}/setup`)).status).toBe(404);
      for (const [suffix, body] of [
        ["", input()],
        ["/matrix", { principalId: "prn_00000000000000000001" }],
      ] as const) {
        expect(
          (
            await client.request(`/stations/${id}/setup${suffix}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            })
          ).status,
        ).toBe(404);
      }
    }
  } finally {
    await deleteTestUser(stranger);
  }
});

// ---------------------------------------------------------------------------
// The agent is created at the plane (decision D3). Planes scripted per test.
// ---------------------------------------------------------------------------

const hex20 = () => crypto.randomUUID().replace(/-/g, "").slice(0, 20);

/** An in-memory plane: the principals it knows, and every write the hub asked of it. */
function fakePlane(
  o: {
    humanGrant?: PlaneGrant | null;
    agents?: PlanePrincipal[];
    onCreate?: (id: string) => Promise<void>;
    grantFails?: () => Error;
  } = {},
) {
  const calls: string[] = [];
  const created: string[] = [];
  const known = new Map<string, PlanePrincipal>();
  const add = (p: PlanePrincipal) => known.set(p.id, p);
  add({
    id: planeActor,
    kind: "human",
    handle: `setup-${run}-planeop`,
    displayName: null,
    organizationId: "org_test",
    suspended: false,
    grant: o.humanGrant ?? null,
  });
  for (const a of o.agents ?? []) add(a);
  const unexpected = async (): Promise<never> => {
    throw new Error("station setup must not make this plane call");
  };
  const client: OrgPlaneClient = {
    agentToken: unexpected,
    serviceToken: unexpected,
    assertionToken: unexpected,
    lookupIdentity: unexpected,
    identitiesOf: unexpected,
    getPrincipal: unexpected,
    listPrincipals: unexpected,
    accessGrants: unexpected,
    unsuspend: unexpected,
    createAgent: async ({ handle, displayName }) => {
      const id = `prn_${hex20()}`;
      created.push(id);
      calls.push(`create ${handle}`);
      add({ id, kind: "agent", handle, displayName, organizationId: "org_test", suspended: false, grant: null });
      await o.onCreate?.(id);
      return { id };
    },
    linkIdentity: async (id, system, ext) => void calls.push(`link ${id} ${system} ${ext}`),
    putGrant: async (id, grant) => {
      calls.push(`grant ${id} ${JSON.stringify(grant)}`);
      if (o.grantFails) throw o.grantFails();
      known.set(id, { ...known.get(id)!, grant });
    },
    suspend: async (id) => {
      calls.push(`suspend ${id}`);
      known.set(id, { ...known.get(id)!, suspended: true });
    },
  };
  const directory: PrincipalDirectory = {
    principal: async (id) => known.get(id) ?? null,
    identity: unexpected,
    identitiesOf: unexpected,
    list: async (kind) => [...known.values()].filter((p) => !kind || p.kind === kind),
    invalidate: () => {},
  };
  const restores = [
    setOrgPlaneForTests(TEST_PLANE),
    setOrgPlaneClientForTests(client),
    setPrincipalDirectoryForTests(directory),
  ];
  return { calls, created, restore: () => restores.reverse().forEach((r) => r()) };
}
const planeAgent = (handle: string, suspended = false): PlanePrincipal => ({
  id: `prn_${hex20()}`,
  kind: "agent",
  handle,
  displayName: handle,
  organizationId: "org_test",
  suspended,
  grant: null,
});
const planeRequest = (id: string, body: unknown) => request(id, body, planeActor);

test("a new agent is created and linked remotely; the hub mints no principal of its own", async () => {
  onProvisionStation(async () => {}, "matrix.example");
  const plane = fakePlane();
  try {
    const id = await station(planeActor);
    const body = { ...input(), dispatch: "none" };
    const res = await planeRequest(id, body);
    expect(res.status).toBe(200);
    const result = (await res.json()) as { principalId: string; matrix: { address: string | null } };
    expect(result.principalId).toBe(plane.created[0]!);
    // The hub has no principals table to write to (Task 17): the plane's calls are all there is.
    expect(plane.calls).toEqual([
      `create ${body.agent.handle}`,
      `link ${result.principalId} matrix @agent_${body.agent.handle}:matrix.example`,
    ]);
    const [row] = await db.select().from(stations).where(eq(stations.id, id));
    expect(row!.principalId).toBe(result.principalId);
    // The address comes from the plane's handle, not a local principals row that does not exist.
    expect(result.matrix.address).toBe(`@agent_${body.agent.handle}:matrix.example`);
  } finally {
    plane.restore();
    onProvisionStation(null);
  }
});

test("dispatch me appends the agent to the placing human's grant once; a retry never regrants", async () => {
  const plane = fakePlane({ humanGrant: { mayDispatch: ["prn_00000000000000000099"], mayGrantReach: true, scopes: ["runs:write"] } });
  try {
    const id = await station(planeActor);
    const body = input();
    const first = await planeRequest(id, body);
    expect(first.status).toBe(200);
    const { principalId } = (await first.json()) as { principalId: string };
    expect(plane.calls.filter((c) => c.startsWith("grant "))).toEqual([
      `grant ${planeActor} ${JSON.stringify({ mayDispatch: ["prn_00000000000000000099", principalId], mayGrantReach: true, scopes: ["runs:write"] })}`,
    ]);
    const retry = await planeRequest(id, body);
    expect(retry.status).toBe(200);
    expect(((await retry.json()) as { principalId: string }).principalId).toBe(principalId);
    // The receipt answers the retry: no second agent, no second grant write.
    expect(plane.created).toHaveLength(1);
    expect(plane.calls.filter((c) => c.startsWith("grant "))).toHaveLength(1);
  } finally {
    plane.restore();
  }
});

test("a dispatch grant the plane did not record is a 502 naming the placed agent, which stays placed and active", async () => {
  const plane = fakePlane({ grantFails: () => new OrgPlaneError(0, "unreachable") });
  try {
    const id = await station(planeActor);
    const res = await planeRequest(id, input());
    expect(res.status).toBe(502);
    const body = (await res.json()) as { principalId: string };
    expect(body.principalId).toBe(plane.created[0]!);
    const [row] = await db.select().from(stations).where(eq(stations.id, id));
    expect(row!.principalId).toBe(body.principalId);
    expect(plane.calls.some((c) => c.startsWith("suspend "))).toBe(false);
  } finally {
    plane.restore();
  }
});

test("a failure after the commit never suspends the agent the station now holds", async () => {
  const plane = fakePlane({ grantFails: () => new TypeError("a bug, not a refusal") });
  try {
    const id = await station(planeActor);
    expect((await planeRequest(id, input())).status).toBe(500);
    const [row] = await db.select().from(stations).where(eq(stations.id, id));
    expect(row!.principalId).toBe(plane.created[0]!);
    expect(plane.calls.some((c) => c.startsWith("suspend "))).toBe(false);
  } finally {
    plane.restore();
  }
});

test("an occupied station refuses setup without creating an agent at the plane", async () => {
  const plane = fakePlane();
  try {
    const id = await station(planeActor);
    expect((await planeRequest(id, { ...input(), dispatch: "none" })).status).toBe(200);
    expect((await planeRequest(id, { ...input(), dispatch: "none" })).status).toBe(409);
    expect(plane.created).toHaveLength(1);
  } finally {
    plane.restore();
  }
});

test("a placement that fails after the agent was created suspends that agent", async () => {
  let id = "";
  const occupant = `prn_${hex20()}`;
  // The station is taken between the hub's pre-check and its transaction.
  const plane = fakePlane({
    onCreate: async () => {
      await db.update(stations).set({ principalId: occupant }).where(eq(stations.id, id));
    },
  });
  try {
    id = await station(planeActor);
    const res = await planeRequest(id, { ...input(), dispatch: "none" });
    expect(res.status).toBe(409);
    expect(plane.created).toHaveLength(1);
    expect(plane.calls).toContain(`suspend ${plane.created[0]}`);
  } finally {
    plane.restore();
  }
});

test("concurrent retries place one agent and suspend the one that lost", async () => {
  const plane = fakePlane();
  try {
    const id = await station(planeActor);
    const body = { ...input(), dispatch: "none" };
    const responses = await Promise.all([planeRequest(id, body), planeRequest(id, body)]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    const ids = await Promise.all(responses.map(async (r) => ((await r.json()) as { principalId: string }).principalId));
    expect(ids[0]).toBe(ids[1]!);
    const [row] = await db.select().from(stations).where(eq(stations.id, id));
    expect(row!.principalId).toBe(ids[0]!);
    // Every agent the plane created but the station did not take is suspended.
    for (const c of plane.created.filter((c) => c !== ids[0])) expect(plane.calls).toContain(`suspend ${c}`);
    expect(plane.calls).not.toContain(`suspend ${ids[0]}`);
  } finally {
    plane.restore();
  }
});

test("an existing agent is checked at the plane, not in the local tables", async () => {
  const ok = planeAgent(`setup-${run}-plane-spare`);
  const susp = planeAgent(`setup-${run}-plane-susp`, true);
  const plane = fakePlane({ agents: [ok, susp] });
  try {
    const place = async (principalId: string) =>
      planeRequest(await station(planeActor), {
        requestId: crypto.randomUUID(),
        agent: { kind: "existing", principalId },
        dispatch: "none",
      });
    expect((await place(susp.id)).status).toBe(403);
    expect((await place(`prn_${hex20()}`)).status).toBe(404);
    expect((await place(planeActor)).status).toBe(404); // a human, not an agent
    const res = await place(ok.id);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { principalId: string }).principalId).toBe(ok.id);
    expect(plane.created).toHaveLength(0);
  } finally {
    plane.restore();
  }
});

test("dispatch me needs the caller to be a principal, and is refused before any agent is created", async () => {
  const plane = fakePlane();
  try {
    // A pre-cutover user id, not a prn_: it names no human principal.
    const res = await request(await station(unmappedActor), input(), unmappedActor);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Your active operator identity is required to grant dispatch access",
    );
    expect(plane.created).toHaveLength(0);
  } finally {
    plane.restore();
  }
});

test("the options list unplaced, unsuspended agents from the plane with their dispatchers", async () => {
  const free = planeAgent(`setup-${run}-plane-free`);
  const susp = planeAgent(`setup-${run}-plane-off`, true);
  const placed = planeAgent(`setup-${run}-plane-placed`);
  const plane = fakePlane({ agents: [free, susp, placed], humanGrant: { mayDispatch: [free.id], mayGrantReach: false, scopes: [] } });
  try {
    const id = await station(planeActor);
    await db.update(stations).set({ principalId: placed.id }).where(eq(stations.id, id));
    const options = (await (await app(planeActor).request("/station-setup/options")).json()) as {
      agents: { id: string; handle: string; displayName: string | null; dispatchers: string[] }[];
    };
    expect(options.agents).toEqual([{ id: free.id, handle: free.handle, displayName: free.displayName, dispatchers: [`setup-${run}-planeop`] }]);
  } finally {
    plane.restore();
  }
});

test("setup on an empty station marks its forge API grants revoking and kicks the revoke after commit", async () => {
  const { harness } = await import("../../tests/helpers/forge-api-harness");
  const { configureForgeApiReconcile } = await import("../services/forge-api/reconcile");
  const { pollUntil } = await import("../../tests/helpers/wait");
  const id = await station();
  const grantId = `fag_setup_${crypto.randomUUID().replace(/-/g, "")}`;
  const name = `agentpod-${grantId}-g1`;
  // A grant can sit on an unoccupied station (supplied/app grants do not need an occupant); a
  // minted row stands in here so the kick's provider call is observable.
  await rawSql`
    INSERT INTO station_forge_api_grants (id, tenant_id, station_id, station_id_snapshot, provider, instance, mode, account,
      expected_login, repositories, preset, rules, allow_graphql, state, token_handle, generation, created_by, created_at, updated_at)
    VALUES (${grantId}, ${BOOTSTRAP_TENANT_ID}, ${id}, ${id}, 'forgejo', 'https://forge.recon.test', 'minted', 'someone',
      'someone', '["o/r"]'::jsonb, 'read', '[]'::jsonb, false, 'delivered', ${JSON.stringify({ name })}::jsonb, 1, ${actor}, now(), now())`;
  const h = harness();
  configureForgeApiReconcile(h.deps, { schedule: false });
  try {
    const res = await request(id, input());
    expect(res.status).toBe(200);
    const [row] = await rawSql`SELECT state, state_reason FROM station_forge_api_grants WHERE id = ${grantId}`;
    expect(["revoking", "revoked"]).toContain(row!.state);
    await pollUntil(() => h.revoked.some((r) => r.name === name));
  } finally {
    configureForgeApiReconcile(null);
    await rawSql`DELETE FROM station_forge_api_grants WHERE id = ${grantId}`;
    await rawSql`DELETE FROM station_audit WHERE params_summary->>'grantId' = ${grantId}`;
  }
});
