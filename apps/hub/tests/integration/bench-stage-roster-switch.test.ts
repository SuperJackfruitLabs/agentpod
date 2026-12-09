/**
 * `fleet bench stage add` on a board whose agent still claims with a token (#974).
 *
 * What these hold:
 * - the switch to station-plane sign-in is checked before anything is written, with a trial exchange
 *   of the occupant's grant, and a grant missing `claim` or `run` refuses the whole `add` by name,
 *   leaving the node, the roster row and its token exactly as they were;
 * - a node refusal after a passing check leaves the row unswitched too;
 * - `fleet bridge switch-check` reports every token row, and which would pass, writing nothing;
 * - a switched row keeps its old claim token (the same ciphertext, never shown), until its first
 *   accepted claim on the source; until then `stage rm --restore-token` or `bridge restore-token`
 *   returns it to that token with no new one, and after it both are refused.
 */
process.env.DATABASE_URL ||= "postgres://agentpod:agentpod-dev-password@localhost:5434/agentpod";
process.env.NODE_ENV = "test";
process.env.ENCRYPTION_KEY ||= "bench-switch-test-key-0123456789";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { HelloMsg } from "@agentpod/contract";

import { db } from "../../src/db/drizzle";
import { tenants } from "../../src/db/schema/tenants";
import { nodes } from "../../src/db/schema/nodes";
import { stations } from "../../src/db/schema/stations";
import { bridgeAgents } from "../../src/db/schema/bridge";
import { benchStages } from "../../src/db/schema/bench-stages";
import { stationAudit } from "../../src/db/schema/audit";
import { adminBenchRouter } from "../../src/routes/admin-bench";
import { adminBridgeAgentsRouter } from "../../src/routes/admin-bridge-agents";
import { connectionManager, handleNodeMessage } from "../../src/services/broker";
import { setNodeCapabilities } from "../../src/services/nodes/registry";
import { reloadStageProfiles } from "../../src/services/bridge/bench-stage-store";
import { forgetPreviousToken, readBridgeRoster } from "../../src/services/bridge/roster";
import { forgetOnce } from "../../src/services/bridge/loop";
import { SuperpipelineClient } from "../../src/services/bridge/superpipeline";
import { encrypt } from "../../src/utils/encryption";
import { setOrgPlaneClientForTests } from "../../src/auth/org-plane/client";
import { TEST_PLANE } from "../../src/auth/org-plane/config";
import { fakePlane, fakePlaneJwks, signPlaneToken } from "../helpers/fake-plane";
import { createTestUser, deleteTestUsers } from "../helpers/database";
import { ensurePgMigrations } from "../helpers/pg-migrations";

const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, n);
const suffix = hex(20);
const organizationId = "org_" + suffix;
const tenantId = "fleet_" + hex(20), nodeId = "node_sw_" + suffix;
const owner = "prn_" + hex(20), reporter = "prn_" + hex(20);
/** Two stations: one whose occupant's grant lacks `run`, one whose grant has both scopes. */
const shortStation = "station_short_" + suffix, fullStation = "station_full_" + suffix;
const shortOccupant = "prn_" + hex(20), fullOccupant = "prn_" + hex(20), remoteOccupant = "prn_" + hex(20);
const BOARD = "brd_" + hex(16);
const AUDIENCE = "https://staging-app.superpipeline.dev";
const TOKEN_SHORT = `spa_${"5a5a5a5a".repeat(6)}`, TOKEN_FULL = `spa_${"6b6b6b6b".repeat(6)}`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const scopes = new Map<string, string>([[shortOccupant, "claim"], [fullOccupant, "claim run"], [remoteOccupant, "claim run"]]);
const envKeys = ["PROPOSED_CHECKPOINT_COORDINATOR", "ENFORCE_CONTROL_PAIR", "SUPERPIPELINE_BASE_URL"] as const;
const priorEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

// ── a node that keeps a registry, as the Go node does (see bench-stages.test.ts) ──

type Local = { id: string; tenant_id: string; board_id: string; agent_id: string; station_id: string; checkpoint_repository: string;
  repositories: { name: string; repository: string; object_format: string }[] };
const node = {
  profiles: new Map<string, Local>(), worker: "e".repeat(64), coordinator: "f".repeat(64), host: "host_" + suffix,
  requests: [] as string[], refuse: "",
  status() {
    const digest = sha(JSON.stringify([...this.profiles.values()]));
    return { configured: true, valid: true, node_id: nodeId, host_id: this.host, registry_sha256: digest,
      worker_sha256: this.worker, worker_installed_sha256: this.worker,
      coordinator_implementation_sha256: this.coordinator, coordinator_installed_sha256: this.coordinator,
      benchd: { reachable: true, managed: true, data_free_bytes: 8 * 1024 ** 3, state_free_bytes: 4 * 1024 ** 3 },
      profiles: [...this.profiles.values()].map((p) => ({ id: p.id, checkpoint_repository: p.checkpoint_repository, launch: "registered-v1",
        repositories: p.repositories.map((r) => ({ name: r.name, repository_sha256: sha(r.repository), object_format: r.object_format })),
        target: { tenant_id: p.tenant_id, board_id: p.board_id, agent_id: p.agent_id, station_id: p.station_id, node_id: nodeId,
          host_id: this.host, registry_sha256: digest, coordinator_implementation_sha256: this.coordinator,
          execution_mode: "linux-cgroup-v2", bench_protocol: "superbench.v2", worker_version: "agentpod.superbench-worker.v2",
          worker_sha256: this.worker } })) };
  },
  answer(verb: string, params: unknown): unknown {
    this.requests.push(verb);
    if (this.refuse) throw new Error(this.refuse);
    if (verb === "bench.registry.status") return this.status();
    if (verb === "bench.registry.remove") {
      if (!this.profiles.delete(z.object({ id: z.string() }).parse(params).id)) throw new Error("not_found: no such profile");
      return this.status();
    }
    // A change merges into the profile it names, as the Go node's does: a `set` sends only what changed.
    const change = z.object({ profile: z.object({ id: z.string(), tenant_id: z.string(), board_id: z.string(), agent_id: z.string(),
      station_id: z.string(), checkpoint_repository: z.string().optional(), repositories: z.array(z.object({ name: z.string(),
        repository: z.string(), object_format: z.string() }).loose()).optional() }).loose() }).loose().parse(params).profile;
    const before = this.profiles.get(change.id);
    const checkpoint = change.checkpoint_repository ?? before?.checkpoint_repository;
    const repositories = change.repositories ?? before?.repositories;
    if (!checkpoint || !repositories) throw new Error("invalid_request: a new profile needs its repositories");
    this.profiles.set(change.id, { ...change, checkpoint_repository: checkpoint, repositories });
    return this.status();
  },
};

// ── the hub ──────────────────────────────────────────────────────────────────

let userId = "";
const app = () => new Hono().use("*", async (c, next) => {
  c.set("user", { id: userId, authType: "org_plane", tenantId, workspaceRole: "admin" });
  await next();
}).route("/bench", adminBenchRouter).route("/bridge", adminBridgeAgentsRouter);
const call = (method: string, path: string, body?: unknown) => app().request(path, {
  method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const addBody = (name: string, stationId: string, over: Record<string, unknown> = {}) => ({
  name, boardId: BOARD, stationId, agentId: "agt_" + suffix.slice(0, 12), sourceTenantId: "tnt_" + suffix.slice(0, 16), ...over,
  repositories: [{ name: "app", provider: "forge", repository: "example/app", cloneUrl: "/srv/app.git" }],
  checkpointRepository: "app", worker: { arguments: ["/usr/local/libexec/w"] }, ...over });
const rowOf = async (key: string) =>
  (await db.select().from(bridgeAgents).where(and(eq(bridgeAgents.tenantId, tenantId), eq(bridgeAgents.key, key))))[0];
const Refusal = z.object({ error: z.string(), code: z.string().optional() });

let restorePlane: () => void = () => {};
const realFetch = globalThis.fetch;
/** The board as SuperPipeline's `GET /v1/boards/:id` answers it: its stages, or a refusal status. */
const board: { stages: Array<Record<string, unknown>>; status: number; reads: string[] } = { stages: [], status: 200, reads: [] };
/** The ciphertext each token row was stored with, to compare the kept copy against. */
const stored = new Map<string, string>();

beforeAll(async () => {
  await ensurePgMigrations();
  userId = (await createTestUser({ name: "bench-switch" })).id;
  Object.assign(process.env, { ENFORCE_CONTROL_PAIR: "true", PROPOSED_CHECKPOINT_COORDINATOR: "true", SUPERPIPELINE_BASE_URL: AUDIENCE });
  for (const id of [shortOccupant, fullOccupant, remoteOccupant]) fakePlane.addAgent({ id });
  fakePlane.addHuman({ id: owner, grant: { mayDispatch: [shortOccupant, fullOccupant, remoteOccupant] } });
  for (const id of [shortOccupant, fullOccupant, remoteOccupant, owner]) {
    const p = fakePlane.principals.get(id);
    if (p) p.organizationId = organizationId;
  }
  restorePlane = setOrgPlaneClientForTests({
    ...fakePlane,
    agentToken: async (principal, aud) => ({ expiresIn: 300, accessToken: await signPlaneToken({ sub: principal, principalKind: "agent",
      aud, ent: ["superpipeline"], org: organizationId, scope: scopes.get(principal) ?? "" }) }),
    serviceToken: async (aud) => ({ expiresIn: 300, accessToken: await signPlaneToken({ sub: reporter, principalKind: "service",
      aud, ent: ["superpipeline"], org: organizationId, scope: "checkpoints:submit checkpoints:read" }) }),
  });
  globalThis.fetch = Object.assign(async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const address = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    if (address === TEST_PLANE.jwksUrl) return Response.json(await fakePlaneJwks());
    if (address === `${AUDIENCE}/v1/boards/${BOARD}`) {
      board.reads.push(new Headers(init?.headers).get("authorization")?.split(" ")[0] ?? "none");
      return board.status === 200 ? Response.json({ boardId: BOARD, stages: board.stages })
        : Response.json({ error: { code: "SCOPE_REQUIRED" } }, { status: board.status });
    }
    return realFetch(url, init);
  }, { preconnect: realFetch.preconnect });
  await db.insert(tenants).values({ id: tenantId, name: "bench switch fixture", externalSource: "org-plane", externalId: organizationId });
  await db.insert(nodes).values({ id: nodeId, tenantId, userId: owner, name: "bench", hostname: "bench", os: "linux", arch: "amd64",
    secretHash: "x", status: "online", lastSeenAt: new Date() });
  const hello = HelloMsg.parse({ type: "hello", hostInfo: { hostname: "bench", os: "linux", arch: "amd64", cpuCount: 2 },
    capabilities: ["posture", "bench.registry.manage"] });
  await setNodeCapabilities(nodeId, hello.capabilities ?? null);
  for (const [id, occupant] of [[shortStation, shortOccupant], [fullStation, fullOccupant]] as const)
    await db.insert(stations).values({ id, tenantId, userId: owner, principalId: occupant, occupancyEpoch: 2, nodeId,
      stationKey: id, kind: "leaf", displayName: id, harness: "hermes", workspacePath: "/w" });
  // Two agents already working the board with their claim tokens.
  for (const [key, stationId, token] of [["short", shortStation, TOKEN_SHORT], ["full", fullStation, TOKEN_FULL]] as const) {
    const tokenEncrypted = await encrypt(token);
    stored.set(key, tokenEncrypted);
    await db.insert(bridgeAgents).values({ tenantId, key, boardId: BOARD, stationId, tokenEncrypted });
  }
  connectionManager.register(nodeId, (message) => {
    if (message.type !== "req" || !message.verb.startsWith("bench.registry.")) return;
    try {
      handleNodeMessage(nodeId, { type: "res", id: message.id, ok: true, data: node.answer(message.verb, message.params ?? {}) });
    } catch (error) {
      handleNodeMessage(nodeId, { type: "res", id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
});

beforeEach(() => {
  node.refuse = "";
  node.requests = [];
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  restorePlane();
  connectionManager.unregister(nodeId);
  await db.delete(benchStages).where(eq(benchStages.tenantId, tenantId));
  await db.delete(stationAudit).where(eq(stationAudit.tenantId, tenantId));
  await db.delete(bridgeAgents).where(eq(bridgeAgents.tenantId, tenantId));
  await db.delete(stations).where(eq(stations.tenantId, tenantId));
  await db.delete(nodes).where(eq(nodes.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  await reloadStageProfiles();
  await deleteTestUsers([userId]);
  for (const id of [shortOccupant, fullOccupant, remoteOccupant, owner]) fakePlane.remove(id);
  for (const k of envKeys) { const v = priorEnv[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe("before the switch", () => {
  test("switch-check reports every token row and which would pass, naming a missing scope, and writes nothing", async () => {
    const res = await call("GET", "/bridge/switch-check");
    expect(res.status).toBe(200);
    const body = z.object({ rows: z.array(z.object({ key: z.string(), wouldPass: z.boolean(), detail: z.string().optional() }).loose()),
      wouldPass: z.number(), wouldFail: z.number() }).parse(await res.json());
    expect(body.rows.map((r) => [r.key, r.wouldPass])).toEqual([["full", true], ["short", false]]);
    expect(body.rows.find((r) => r.key === "short")?.detail).toContain("missing the `run` scope");
    expect({ pass: body.wouldPass, fail: body.wouldFail }).toEqual({ pass: 1, fail: 1 });
    // Read-only: both rows still claim with their own tokens.
    for (const key of ["short", "full"]) expect(await rowOf(key)).toMatchObject({ credentialSource: null, tokenEncrypted: stored.get(key) });
    // No ciphertext or token in the report.
    const raw = JSON.stringify(body);
    for (const secret of [TOKEN_SHORT, TOKEN_FULL, ...stored.values()]) expect(raw).not.toContain(secret);
  });

  test("add refuses a switch whose grant lacks a scope, by name, and changes nothing anywhere", async () => {
    const res = await call("POST", "/bench/stages", addBody("short-stage", shortStation));
    expect(res.status).toBe(409);
    const refusal = Refusal.parse(await res.json());
    expect(refusal.code).toBe("ROSTER_SWITCH_REFUSED");
    expect(refusal.error).toContain("missing the `run` scope");
    expect(node.requests).toEqual([]);
    expect(await rowOf("short")).toMatchObject({ credentialSource: null, tokenEncrypted: stored.get("short"), previousTokenEncrypted: null });
    expect(await db.select().from(benchStages).where(eq(benchStages.tenantId, tenantId))).toEqual([]);
  });

  test("a node refusal after a passing check leaves the row claiming with its token", async () => {
    node.refuse = "invalid_request: no";
    const res = await call("POST", "/bench/stages", addBody("full-stage", fullStation));
    expect(res.status).toBe(502);
    expect(await rowOf("full")).toMatchObject({ credentialSource: null, tokenEncrypted: stored.get("full"), previousTokenEncrypted: null });
  });
});

describe("after the switch", () => {
  test("add switches the row and keeps its old token aside, the same ciphertext, shown nowhere", async () => {
    const res = await call("POST", "/bench/stages", addBody("full-stage", fullStation));
    expect(res.status).toBe(201);
    const text = await res.text();
    const body = z.object({ rosterSwitched: z.string(), nextSteps: z.array(z.string()) }).loose().parse(JSON.parse(text));
    expect(body.rosterSwitched).toBe("full");
    expect(body.nextSteps[0]).toContain("fleet bridge restore-token full");
    const row = await rowOf("full");
    expect(row?.credentialSource).toMatchObject({ kind: "station-plane", principalId: fullOccupant });
    expect(row?.tokenEncrypted).toBe("");
    expect(row?.previousTokenEncrypted).toBe(stored.get("full") ?? "unset");
    // What a human reads says it is kept; nothing shows it.
    const listed = await (await call("GET", "/bridge")).text();
    expect(JSON.parse(listed).agents.find((a: { key: string }) => a.key === "full")).toMatchObject({ hasToken: false, keepsPreviousToken: true });
    for (const secret of [TOKEN_FULL, stored.get("full") ?? "unset"]) {
      expect(text).not.toContain(secret);
      expect(listed).not.toContain(secret);
    }
    // The bridge spends the source, not the kept token, and knows the token is kept.
    const secrets = (await readBridgeRoster(tenantId)).find((a) => a.key === "full");
    expect(secrets).toMatchObject({ token: "", keepsPreviousToken: true });
  });

  test("rm --restore-token returns the row to its previous token with no new one", async () => {
    const res = await call("DELETE", "/bench/stages/full-stage?restoreToken=true");
    expect(res.status).toBe(200);
    expect(z.object({ tokenRestored: z.boolean() }).loose().parse(await res.json()).tokenRestored).toBe(true);
    expect(await rowOf("full")).toMatchObject({ credentialSource: null, tokenEncrypted: stored.get("full"), previousTokenEncrypted: null });
    expect((await readBridgeRoster(tenantId)).find((a) => a.key === "full")?.token).toBe(TOKEN_FULL);
  });

  test("restore-token works until the first accepted claim on the source, and is refused after it", async () => {
    expect((await call("POST", "/bench/stages", addBody("full-stage-2", fullStation))).status).toBe(201);
    expect((await call("POST", "/bridge/full/restore-token")).status).toBe(200);
    expect(await rowOf("full")).toMatchObject({ credentialSource: null, tokenEncrypted: stored.get("full") });
    // A row with a token has nothing to restore.
    expect(Refusal.parse(await (await call("POST", "/bridge/full/restore-token")).json()).code).toBe("NO_TOKEN_TO_RESTORE");
    expect((await call("POST", "/bridge/nobody/restore-token")).status).toBe(404);

    // Switched again (the stage is still registered, so through the roster), then the first claim is accepted.
    expect((await call("PATCH", "/bridge/full", { credentialSource: { version: 1, kind: "station-plane" } })).status).toBe(200);
    expect((await rowOf("full"))?.previousTokenEncrypted).toBe(stored.get("full") ?? "unset");
    const before = await rowOf("full");
    await forgetPreviousToken(tenantId, "full");
    const after = await rowOf("full");
    expect(after?.previousTokenEncrypted).toBeNull();
    // Forgetting restarts no loop: neither the timestamp nor anything in the revision moved.
    expect(after?.updatedAt).toEqual(before?.updatedAt ?? new Date(0));
    expect(Refusal.parse(await (await call("POST", "/bridge/full/restore-token")).json()).code).toBe("NO_TOKEN_TO_RESTORE");
    const rm = await call("DELETE", "/bench/stages/full-stage-2?restoreToken=true");
    expect(rm.status).toBe(409);
    expect(Refusal.parse(await rm.json()).code).toBe("NO_TOKEN_TO_RESTORE");
    // Refused before anything was removed.
    expect(await db.select().from(benchStages).where(and(eq(benchStages.tenantId, tenantId), eq(benchStages.name, "full-stage-2")))).toHaveLength(1);
  });
});

const fetchAnswering = (status: number) => async () =>
  new Response(JSON.stringify(status === 200 ? { claimed: false } : { error: "no" }), { status });
/** The doctor's lines for a stage, by check. */
const stageDoctor = async (name: string) => Object.fromEntries(z.object({ checks: z.array(z.object({ check: z.string(),
  ok: z.boolean().nullable(), detail: z.string(), warn: z.boolean().optional() })) })
  .parse(await (await call("GET", `/bench/doctor?stage=${name}`)).json()).checks.map((c) => [c.check, c]));

describe("the first accepted claim", () => {
  const otherBoard = "brd_" + hex(16);

  test("the client reports an accepted claim request, card or none, and not a refused one", async () => {
    let accepted = 0;
    const client = (status: number) => new SuperpipelineClient({ baseUrl: AUDIENCE, boardId: otherBoard, token: "", credential: async () => "jwt",
      onClaimAccepted: () => { accepted++; }, fetch: fetchAnswering(status) });
    expect((await client(200).claimNext()).work).toBeNull();
    expect(accepted).toBe(1);
    await expect(client(403).claimNext()).rejects.toThrow();
    expect(accepted).toBe(1);
  });

  test("forgetOnce forgets once, and retries after a failed write without failing the claim", async () => {
    const calls: string[] = [];
    let fail = true;
    const logged: string[] = [];
    const hook = forgetOnce(tenantId, "k", (m) => logged.push(m), async (_t, key) => {
      calls.push(key);
      if (fail) throw new Error("db down");
    });
    hook();
    await Bun.sleep(5);
    expect(logged).toHaveLength(1);
    fail = false;
    hook();
    await Bun.sleep(5);
    hook();
    hook();
    await Bun.sleep(5);
    expect(calls).toEqual(["k", "k"]);
  });
});

describe("fleet bench doctor --station, before the stage exists (#975)", () => {
  const agentNode = "node_agent_" + suffix, remoteStation = "station_remote_" + suffix;
  const Doctor = z.object({ checks: z.array(z.object({ check: z.string(), ok: z.boolean().nullable(), detail: z.string(),
    next: z.string().optional() })) });
  const doctor = async (query: string) => {
    const res = await call("GET", `/bench/doctor?${query}`);
    expect(res.status).toBe(200);
    return Object.fromEntries(Doctor.parse(await res.json()).checks.map((c) => [c.check, c]));
  };

  beforeAll(async () => {
    // The agent's own node: not connected, so anything asked of it is answered "offline".
    await db.insert(nodes).values({ id: agentNode, tenantId, userId: owner, name: "agent", hostname: "agent", os: "linux", arch: "amd64",
      secretHash: "x", status: "online", lastSeenAt: new Date() });
    await setNodeCapabilities(agentNode, ["posture", "bench.remote.attach"]);
    await db.insert(stations).values({ id: remoteStation, tenantId, userId: owner, principalId: remoteOccupant, occupancyEpoch: 2,
      nodeId: agentNode, stationKey: remoteStation, kind: "leaf", displayName: "remote", harness: "hermes", workspacePath: "/w" });
    await db.insert(bridgeAgents).values({ tenantId, key: "remote-row", boardId: BOARD, stationId: remoteStation,
      tokenEncrypted: await encrypt(TOKEN_FULL) });
  });

  test("a token row is the row stage add will switch, reported with the switch's trial exchange", async () => {
    const short = await doctor(`station=${shortStation}`);
    expect(short["roster: credential source"]).toMatchObject({ ok: true });
    expect(short["roster: credential source"]?.detail).toContain("will switch short to station-plane sign-in");
    expect(short["agent grant: claim and run"]).toMatchObject({ ok: false });
    expect(short["agent grant: claim and run"]?.detail).toContain("missing the `run` scope");
    const remote = await doctor(`station=${remoteStation}`);
    expect(remote["agent grant: claim and run"]).toMatchObject({ ok: true });
    // Read-only: the token row still claims with its token.
    expect(await rowOf("remote-row")).toMatchObject({ credentialSource: null, previousTokenEncrypted: null });
  });

  test("--execution remote --bench-node N: preflight on the station's node, registry and benchd on N", async () => {
    await setNodeCapabilities(nodeId, ["posture", "bench.registry.manage"]);
    let checks = await doctor(`station=${remoteStation}&execution=remote&benchNode=${nodeId}`);
    // The placement `stage add` would refuse, named before it is tried.
    expect(checks["remote: bench node"]).toMatchObject({ ok: false, next: "fleet nodes update" });
    await setNodeCapabilities(nodeId, ["posture", "bench.registry.manage", "bench.remote.credential"]);
    checks = await doctor(`station=${remoteStation}&execution=remote&benchNode=${nodeId}`);
    expect(checks["remote: bench node"]).toMatchObject({ ok: true });
    expect(checks["remote: station node"]).toMatchObject({ ok: true });
    expect(checks["remote: harness"]).toMatchObject({ ok: true });
    // The Hermes preflight is asked of the station's own node, here offline.
    expect(checks["station: Hermes preflight"]?.detail).toContain(agentNode);
    // The registry and the bench daemon are the bench node's, not the station's (which has none).
    expect(checks["node: online"]?.detail).toBe(`${nodeId} is online`);
    expect(checks["node: registry"]).toMatchObject({ ok: true });
    expect(checks["benchd: reachable"]).toMatchObject({ ok: true });
    expect(node.requests).toContain("bench.registry.status");
    expect(checks["roster: credential source"]?.detail).toContain("will switch remote-row");
    // Without the flags the station is checked as for a one-shot stage: its own node, no preflight.
    const plain = await doctor(`station=${remoteStation}`);
    expect(plain["station: Hermes preflight"]).toBeUndefined();
    expect(plain["node: online"]?.detail).toContain(agentNode);
  });

  test("a bench node outside the workspace is named and never asked", async () => {
    node.requests = [];
    const checks = await doctor(`station=${remoteStation}&execution=remote&benchNode=node_elsewhere`);
    expect(checks["remote: bench node"]).toMatchObject({ ok: false, detail: "no node node_elsewhere in this workspace" });
    expect(checks["node: registry verbs"]).toMatchObject({ ok: false });
    expect(node.requests).toEqual([]);
  });

  test("the flags belong to a station, together", async () => {
    for (const q of ["stage=full-stage-2&execution=remote&benchNode=n", `station=${remoteStation}&execution=remote`,
      `station=${remoteStation}&benchNode=n`, `station=${remoteStation}&execution=elsewhere`])
      expect((await call("GET", `/bench/doctor?${q}`)).status).toBe(400);
  });
});

describe("one policy for a board stage staffed by several agents (#973)", () => {
  const Policy = z.object({ allowUnchanged: z.boolean(), executors: z.array(z.object({ agentId: z.string(), stationId: z.string() })) }).loose();
  const Reply = z.object({ checkpointPolicy: Policy, policyStages: z.array(z.string()), policyConflicts: z.array(z.string()).optional(),
    changed: z.record(z.string(), z.unknown()).optional(), nextSteps: z.array(z.string()) }).loose();
  const agentShort = "agt_short" + suffix.slice(0, 6), agentFull = "agt_" + suffix.slice(0, 12);
  const doctor = stageDoctor;

  test("--allow-unchanged is the printed policy's, and set flips it, named in changed", async () => {
    const res = await call("PATCH", "/bench/stages/full-stage-2", { stageId: "stg_shared", allowUnchanged: true });
    expect(res.status).toBe(200);
    const body = Reply.parse(await res.json());
    expect(body.checkpointPolicy.allowUnchanged).toBe(true);
    expect(body.changed?.allowUnchanged).toEqual({ from: false, to: true });
    expect(body.policyStages).toEqual(["full-stage-2"]);
    const list = z.object({ stages: z.array(z.object({ name: z.string(), allowUnchanged: z.boolean() }).loose()) })
      .parse(await (await call("GET", "/bench/stages")).json());
    expect(list.stages.find((st) => st.name === "full-stage-2")?.allowUnchanged).toBe(true);
  });

  test("a second stage against the same board stage: one policy naming both executors, and each disagreement named", async () => {
    scopes.set(shortOccupant, "claim run");
    const res = await call("POST", "/bench/stages", addBody("short-stage", shortStation, { stageId: "stg_shared", agentId: agentShort }));
    expect(res.status).toBe(201);
    const body = Reply.parse(await res.json());
    expect(body.policyStages).toEqual(["full-stage-2", "short-stage"]);
    expect(body.checkpointPolicy.executors).toEqual([{ agentId: agentShort, stationId: shortStation },
      { agentId: agentFull, stationId: fullStation }].toSorted((a, b) => `${a.agentId}/${a.stationId}`.localeCompare(`${b.agentId}/${b.stationId}`)));
    expect(body.policyConflicts).toEqual(["allowUnchanged: full-stage-2 has true, short-stage has false"]);
    expect(body.nextSteps.join("\n")).toContain("disagree");
    // Agreed: the same policy, printed from either stage.
    const agreed = Reply.parse(await (await call("PATCH", "/bench/stages/short-stage", { allowUnchanged: true })).json());
    expect(agreed.policyConflicts).toBeUndefined();
    expect(agreed.checkpointPolicy).toEqual({ ...body.checkpointPolicy, allowUnchanged: true });
    const fromOther = z.object({ checkpointPolicy: Policy }).loose().parse(await (await call("GET", "/bench/doctor?stage=full-stage-2")).json());
    expect(fromOther.checkpointPolicy).toEqual(agreed.checkpointPolicy);
    expect((await doctor("full-stage-2"))["stage: one policy"]).toMatchObject({ ok: true });
  });

  test("the doctor compares the board's stored policy with the merged one and names each difference", async () => {
    const merged = z.object({ checkpointPolicy: Policy }).loose().parse(await (await call("GET", "/bench/doctor?stage=short-stage")).json()).checkpointPolicy;
    board.stages = [];
    expect((await doctor("short-stage"))["stage: board policy"]).toMatchObject({ ok: false });
    // What a person pasted from one stage's print, before the merge: one executor, allowUnchanged false.
    board.stages = [{ key: "stg_shared", checkpointPolicy: { ...merged, allowUnchanged: false, executors: [merged.executors[0]] } }];
    const line = (await doctor("short-stage"))["stage: board policy"];
    expect(line?.ok).toBe(false);
    expect(line?.detail).toContain("allowUnchanged: the board has false, the hub expects true");
    expect(line?.detail).toContain("executors: the board lacks");
    board.stages = [{ key: "stg_shared", checkpointPolicy: merged }];
    expect((await doctor("short-stage"))["stage: board policy"]).toMatchObject({ ok: true });
    // Read with the agent's own exchanged grant, never a stored token.
    expect(board.reads.at(-1)).toBe("Bearer");
    // A grant that may not read the board is a warning to compare by hand, not a failure.
    board.status = 403;
    try {
      expect((await doctor("short-stage"))["stage: board policy"]).toMatchObject({ ok: null, warn: true });
    } finally { board.status = 200; }
    // A stage registered against another board stage stands alone, and the board has no such stage.
    const alone = Reply.parse(await (await call("PATCH", "/bench/stages/short-stage", { stageId: "stg_other" })).json());
    expect(alone.policyStages).toEqual(["short-stage"]);
    expect(alone.checkpointPolicy.executors).toEqual([{ agentId: agentShort, stationId: shortStation }]);
    expect((await doctor("short-stage"))["stage: board policy"]?.detail).toContain("has no stage stg_other");
  });
});
