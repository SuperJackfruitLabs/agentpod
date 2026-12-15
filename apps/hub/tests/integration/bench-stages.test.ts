/**
 * `fleet bench stage add|set|list|rm` and `fleet bench doctor`, through the admin routes, against a
 * fake node that keeps a registry the way the Go node does (`internal/benchbridge/registry_manage.go`):
 * it merges a profile change, refuses unknown fields, and answers with its own `registry_sha256`.
 *
 * What these hold:
 * - a stage is selected on the next cycle with no restart, pinned to the digest the NODE reported;
 * - moving a stage's board is one PATCH: the node gets the selector only, the roster row follows;
 * - an existing file-based install keeps working with an empty table, and its profiles are adopted
 *   (re-pinned to the node's new digest) the first time the hub rewrites that node's registry;
 * - no response or audit row carries a clone URL or a worker argument;
 * - a node refusal changes nothing on the hub.
 */
process.env.DATABASE_URL ||= "postgres://agentpod:agentpod-dev-password@localhost:5434/agentpod";
process.env.NODE_ENV = "test";
process.env.ENCRYPTION_KEY ||= "bench-stages-test-key-0123456789";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { BenchDoctorCheck, BenchStageView, HelloMsg } from "@agentpod/contract";
import { setNodeCapabilities } from "../../src/services/nodes/registry";
import { stageKeepsBench as keepFor } from "../../src/services/bridge/checkpoint-reclaim";


import { db } from "../../src/db/drizzle";
import { tenants } from "../../src/db/schema/tenants";
import { nodes } from "../../src/db/schema/nodes";
import { stations } from "../../src/db/schema/stations";
import { bridgeAgents } from "../../src/db/schema/bridge";
import { benchStages } from "../../src/db/schema/bench-stages";
import { stationAudit } from "../../src/db/schema/audit";
import { adminBenchRouter } from "../../src/routes/admin-bench";
import { connectionManager, handleNodeMessage } from "../../src/services/broker";
import { installedCheckpointProfiles } from "../../src/services/bridge/checkpoint-profiles";
import { isRemoteProfile, parseCheckpointProfile, type CheckpointProfile } from "../../src/services/bridge/checkpoint-profile";
import { checkpointRuntime, checkpointRuntimeResolver } from "../../src/services/bridge/checkpoint-port";
import { reloadStageProfiles, stageChecksOnly, stageTaskTimeoutSeconds } from "../../src/services/bridge/bench-stage-store";
import { canonicalCheckpoint } from "../../src/services/bridge/checkpoint-json";
import { setOrgPlaneClientForTests } from "../../src/auth/org-plane/client";
import { TEST_PLANE } from "../../src/auth/org-plane/config";
import { fakePlane, fakePlaneJwks, signPlaneToken } from "../helpers/fake-plane";
import { createTestUser, deleteTestUsers } from "../helpers/database";
import { ensurePgMigrations } from "../helpers/pg-migrations";

const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, n);
const suffix = hex(20);
const organizationId = "org_" + suffix;
const tenantId = "fleet_" + suffix, nodeId = "node_" + suffix, stationId = "station_" + suffix;
const owner = "prn_" + hex(20), occupant = "prn_" + hex(20), reporter = "prn_" + hex(20);
// A remote stage's station lives on the agent's own node; the bench is on `nodeId`, the fake node below.
const agentNodeId = "node_agent_" + suffix, remoteStationId = "station_remote_" + suffix, plainStationId = "station_plain_" + suffix;
const remoteOccupant = "prn_" + hex(20), plainOccupant = "prn_" + hex(20);
const BOARD = "brd_" + hex(16), BOARD2 = "brd_" + hex(16), LEGACY_BOARD = "brd_" + hex(16);
const AUDIENCE = "https://staging-app.superpipeline.dev";
const CLONE = "ssh://git@forge.test:2222/example/app.git";
const WORKER = "/usr/local/libexec/bench-worker-" + suffix;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const envKeys = ["PROPOSED_CHECKPOINT_COORDINATOR", "PROPOSED_CHECKPOINT_COORDINATOR_PROFILE_FILE", "ENFORCE_CONTROL_PAIR",
  "SUPERPIPELINE_BASE_URL"] as const;
const priorEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

// ── a node that keeps its registry as the Go node does ───────────────────────

/** Go's `ProfileChange` and `SetRequest`: the node decodes with DisallowUnknownFields, so strict here too. */
const Repo = z.object({ name: z.string(), repository: z.string(), base: z.string().optional(), object_format: z.string() }).strict();
const Change = z.object({ id: z.string(), tenant_id: z.string(), board_id: z.string(), agent_id: z.string(), station_id: z.string(),
  checkpoint_repository: z.string().optional(), repositories: z.array(Repo).optional(), arguments: z.array(z.string()).optional(),
  environment: z.record(z.string(), z.string()).optional(), launch: z.string().optional(),
  principal_id: z.string().regex(/^prn_[0-9a-f]{20}$/).optional() }).strict();
const SetParams = z.object({ profile: Change.optional(), repin: z.boolean().optional() }).strict();
const RemoveParams = z.object({ id: z.string() }).strict();
type LocalProfile = { id: string; tenant_id: string; board_id: string; agent_id: string; station_id: string;
  checkpoint_repository: string; repositories: z.infer<typeof Repo>[]; arguments: string[]; environment: Record<string, string>;
  launch?: string; principal_id?: string };
const must = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`${what} missing`);
  return value;
};
const node = {
  profiles: new Map<string, LocalProfile>(),
  worker: "e".repeat(64), coordinator: "f".repeat(64), host: "host_" + suffix,
  requests: new Array<{ verb: string; params: unknown }>(),
  refuse: "",
  /** Whether this node takes `principal_id` (Go: `bench.registry.principal`); one that predates it refuses the field. */
  takesPrincipals: false,
  /** A registry problem the node reports instead of serving (Go `Problem*`); empty serves. */
  problem: "",
  // The whole file, pins included, as the Go node hashes its registry bytes.
  digest() { return sha(JSON.stringify([this.worker, this.coordinator, [...this.profiles.values()]])); },
  status() {
    const digest = this.digest();
    return { configured: true, valid: true, node_id: nodeId, host_id: this.host, registry_sha256: digest,
      worker_sha256: this.worker, worker_installed_sha256: this.worker,
      coordinator_implementation_sha256: this.coordinator, coordinator_installed_sha256: this.coordinator,
      benchd: { reachable: true, managed: true, data_free_bytes: 8 * 1024 ** 3, state_free_bytes: 4 * 1024 ** 3 },
      profiles: [...this.profiles.values()].map((p) => ({ id: p.id, checkpoint_repository: p.checkpoint_repository, launch: p.launch,
        ...(p.principal_id ? { principal_id: p.principal_id } : {}),
        repositories: p.repositories.map((r) => ({ name: r.name, repository_sha256: sha(r.repository), object_format: r.object_format,
          ...(r.base ? { base: r.base } : {}) })),
        target: { tenant_id: p.tenant_id, board_id: p.board_id, agent_id: p.agent_id, station_id: p.station_id, node_id: nodeId,
          host_id: this.host, registry_sha256: digest, coordinator_implementation_sha256: this.coordinator,
          execution_mode: "linux-cgroup-v2", bench_protocol: "superbench.v2", worker_version: "agentpod.superbench-worker.v2",
          worker_sha256: this.worker } })) };
  },
  answer(verb: string, params: unknown): unknown {
    this.requests.push({ verb, params });
    if (this.refuse) throw new Error(this.refuse);
    if (verb === "bench.registry.status")
      return this.problem ? { ...this.status(), valid: false, problem: this.problem, registry_sha256: undefined, profiles: [] } : this.status();
    if (verb === "bench.registry.remove") {
      if (!this.profiles.delete(RemoveParams.parse(params).id)) throw new Error("not_found: the node's registry has no profile with that id");
      return this.status();
    }
    const parsed = SetParams.safeParse(params);
    if (!parsed.success) throw new Error("invalid_request: not a registry change");
    const change = parsed.data.profile;
    if (change?.principal_id !== undefined && !this.takesPrincipals) throw new Error("invalid_request: not a registry change");
    if (change) {
      const before = this.profiles.get(change.id);
      const repositories = change.repositories ?? before?.repositories;
      // A remote-v1 profile runs no worker, so it needs no arguments (Go `registry.go`).
      const args = change.arguments ?? before?.arguments ?? ((change.launch ?? before?.launch) === "remote-v1" ? [] : undefined);
      const checkpoint = change.checkpoint_repository ?? before?.checkpoint_repository;
      if (!repositories || !args || !checkpoint)
        throw new Error("invalid_request: a new profile needs its repositories, checkpoint repository and worker arguments");
      this.profiles.set(change.id, { ...before, ...change, environment: change.environment ?? before?.environment ?? {},
        repositories: repositories.toSorted((a, b) => (a.name < b.name ? -1 : 1)), arguments: args, checkpoint_repository: checkpoint });
    }
    return this.status();
  },
};

function attachNode() {
  connectionManager.register(nodeId, (message) => {
    if (message.type !== "req") return;
    if (message.verb === "bench.coordinator") {
      // The coordinator's `ready`: it advertises the target its registry serves for the selector.
      const ready = z.object({ operation: z.literal("ready"), tenant_id: z.string(), board_id: z.string(), station_id: z.string() })
        .loose().parse(message.params);
      const served = node.status().profiles.find((p) => p.target.tenant_id === ready.tenant_id &&
        p.target.board_id === ready.board_id && p.target.station_id === ready.station_id);
      handleNodeMessage(nodeId, { type: "res", id: message.id, ok: true, data: served
        ? { version: "agentpod.bench-coordinator.v1", operation: "ready", state: "available", target: served.target }
        : { version: "agentpod.bench-coordinator.v1", operation: "ready", state: "refused", code: "unavailable" } });
      return;
    }
    if (!message.verb.startsWith("bench.registry.")) return;
    try {
      const data = node.answer(message.verb, message.params ?? {});
      handleNodeMessage(nodeId, { type: "res", id: message.id, ok: true, data });
    } catch (error) {
      handleNodeMessage(nodeId, { type: "res", id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
}

// ── the hub ──────────────────────────────────────────────────────────────────

let userId = "";
let root = "";
const app = () => new Hono().use("*", async (c, next) => {
  c.set("user", { id: userId, authType: "org_plane", tenantId, workspaceRole: "admin" });
  await next();
}).route("/bench", adminBenchRouter);
const call = (method: string, path: string, body?: unknown) => app().request(`/bench${path}`, {
  method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

const addBody = (over: Record<string, unknown> = {}) => ({
  name: "review", boardId: BOARD, stationId, agentId: "agt_" + suffix.slice(0, 12), sourceTenantId: "tnt_" + suffix.slice(0, 16),
  stageId: "stg_review", repositories: [{ name: "app", provider: "forge", repository: "example/app", cloneUrl: CLONE, base: "main" }],
  checkpointRepository: "app", worker: { arguments: [WORKER, "--quiet"] }, ...over,
});

const installedFor = (name: string) => installedCheckpointProfiles().find((p) => p.target.tenant_id === tenantId &&
  (p.coordinatorProfileId ?? p.profileKey) === name);

let restorePlane: () => void = () => {};
let serviceScope = "checkpoints:submit checkpoints:read";
const realFetch = globalThis.fetch;
/** The board's stored stages, as SuperPipeline's `GET /v1/boards/:id` returns them, for the doctor's policy check. */
const boards = new Map<string, Array<Record<string, unknown>>>();

beforeAll(async () => {
  await ensurePgMigrations();
  userId = (await createTestUser({ name: "bench-stages" })).id;
  root = realpathSync(mkdtempSync(join(tmpdir(), "bench-stages-"))); chmodSync(root, 0o700);
  Object.assign(process.env, { ENFORCE_CONTROL_PAIR: "true", PROPOSED_CHECKPOINT_COORDINATOR: "true", SUPERPIPELINE_BASE_URL: AUDIENCE });
  delete process.env.PROPOSED_CHECKPOINT_COORDINATOR_PROFILE_FILE;
  for (const id of [occupant, remoteOccupant, plainOccupant]) fakePlane.addAgent({ id });
  fakePlane.addHuman({ id: owner, grant: { mayDispatch: [occupant, remoteOccupant, plainOccupant] } });
  for (const id of [occupant, remoteOccupant, plainOccupant, owner]) must(fakePlane.principals.get(id), "fixture principal").organizationId = organizationId;
  restorePlane = setOrgPlaneClientForTests({
    ...fakePlane,
    agentToken: async (principal, aud) => ({ expiresIn: 300, accessToken: await signPlaneToken({ sub: principal, principalKind: "agent",
      aud, ent: ["superpipeline"], org: organizationId, scope: "claim run" }) }),
    serviceToken: async (aud) => ({ expiresIn: 300, accessToken: await signPlaneToken({ sub: reporter, principalKind: "service",
      aud, ent: ["superpipeline"], org: organizationId, scope: serviceScope }) }),
  });
  globalThis.fetch = Object.assign(async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const address = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    if (address === TEST_PLANE.jwksUrl) return Response.json(await fakePlaneJwks());
    const board = new RegExp(`^${AUDIENCE}/v1/boards/(brd_[0-9a-f]{16})$`).exec(address)?.[1];
    if (board) return boards.has(board) ? Response.json({ boardId: board, stages: boards.get(board) })
      : Response.json({ error: { code: "BOARD_NOT_FOUND" } }, { status: 404 });
    return realFetch(url, init);
  }, { preconnect: realFetch.preconnect });
  await db.insert(tenants).values({ id: tenantId, name: "bench stages fixture", externalSource: "org-plane", externalId: organizationId });
  await db.insert(nodes).values({ id: nodeId, tenantId, userId: owner, name: "bench", hostname: "bench", os: "linux", arch: "amd64",
    secretHash: "x", status: "online", lastSeenAt: new Date() });
  // Through the hello frame's own parse, as the gateway stores it: a capability the contract does
  // not know is filtered there, and seeding the row directly hid exactly that.
  const hello = HelloMsg.parse({ type: "hello", hostInfo: { hostname: "bench", os: "linux", arch: "amd64", cpuCount: 2 },
    capabilities: ["posture", "frames.large", "bench.registry.manage"] });
  await setNodeCapabilities(nodeId, hello.capabilities ?? null);
  await db.insert(stations).values({ id: stationId, tenantId, userId: owner, principalId: occupant, occupancyEpoch: 3,
    nodeId, stationKey: "bench:" + suffix, kind: "leaf", displayName: "bench", harness: "hermes", workspacePath: "/bench" });
  attachNode();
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
  for (const id of [occupant, remoteOccupant, plainOccupant, owner]) fakePlane.remove(id);
  rmSync(root, { recursive: true, force: true });
  for (const k of envKeys) { const v = priorEnv[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

function legacyProfile(registrySHA256: string): CheckpointProfile {
  return parseCheckpointProfile({ version: "agentpod.checkpoint-profile.v1", organizationId, sourceTenantId: "tnt_" + suffix.slice(0, 16),
    sourceOrigin: AUDIENCE, sourceAudience: AUDIENCE, reporterPrincipalId: reporter, ownerPrincipalId: owner, occupantPrincipalId: occupant,
    agentKey: "legacy-row", profileKey: "", coordinatorProfileId: "legacy", occupancyEpoch: 3,
    target: { tenant_id: tenantId, board_id: LEGACY_BOARD, agent_id: "agt_legacy01", station_id: stationId, node_id: nodeId,
      host_id: node.host, registry_sha256: registrySHA256, coordinator_implementation_sha256: node.coordinator,
      execution_mode: "linux-cgroup-v2", bench_protocol: "superbench.v2", worker_version: "agentpod.superbench-worker.v2", worker_sha256: node.worker },
    repositories: [{ name: "sandbox", repositorySHA256: sha("/srv/legacy.git"), provider: "forge", repository: "example/legacy", objectFormat: "sha1" }],
    checkpointRepository: "sandbox" });
}

describe("upgrading a file-based install", () => {
  test("with the table empty, the file's profiles are served exactly as before; the first registry write adopts them", async () => {
    // The pilot as it stands: a hand-written node registry and a hand-written hub profile file.
    node.profiles.set("legacy", { id: "legacy", tenant_id: tenantId, board_id: LEGACY_BOARD, agent_id: "agt_legacy01", station_id: stationId,
      checkpoint_repository: "sandbox", repositories: [{ name: "sandbox", repository: "/srv/legacy.git", base: "main", object_format: "sha1" }],
      arguments: ["/usr/local/libexec/legacy-harness"], environment: {}, launch: "registered-v1" });
    await db.insert(bridgeAgents).values({ tenantId, key: "legacy-row", boardId: LEGACY_BOARD, stationId, profileKey: "",
      tokenEncrypted: "", credentialSource: { version: 1, kind: "station-plane", principalId: occupant, organizationId, audience: AUDIENCE } });
    const before = legacyProfile(node.digest());
    const file = join(root, "checkpoint-profiles.json");
    writeFileSync(file, JSON.stringify({ version: "agentpod.checkpoint-profiles.v1", profiles: [before] }), { mode: 0o600 });
    process.env.PROPOSED_CHECKPOINT_COORDINATOR_PROFILE_FILE = file;
    await reloadStageProfiles();
    expect(installedFor("legacy")).toEqual(before);

    // `fleet bench stage add` on the same node: the node's digest changes for every profile it serves.
    const res = await call("POST", "/stages", addBody());
    expect(res.status).toBe(201);
    const body = z.object({ otherStagesRepinned: z.array(z.string()) }).parse(await res.json());
    expect(body.otherStagesRepinned).toEqual(["legacy"]);
    const adopted = must(installedFor("legacy"), "adopted profile");
    expect(adopted.target.registry_sha256).toBe(node.digest());
    expect(adopted.target.registry_sha256).not.toBe(before.target.registry_sha256);
    expect({ ...adopted, target: { ...adopted.target, registry_sha256: "" } })
      .toEqual({ ...before, target: { ...before.target, registry_sha256: "" } });
    const [row] = await db.select().from(benchStages).where(and(eq(benchStages.tenantId, tenantId), eq(benchStages.name, "legacy")));
    expect(row?.origin).toBe("file");
    // The stale file copy is never served next to it.
    expect(installedCheckpointProfiles().filter((p) => p.target.board_id === LEGACY_BOARD)).toHaveLength(1);
  });
});

describe("a stage set up from the hub", () => {
  test("add pins the node's own digest, creates a source roster row, and is selected with no restart", async () => {
    const profile = must(installedFor("review"), "stage profile");
    expect(profile.target.registry_sha256).toBe(node.digest());
    expect(profile.repositories).toEqual([{ name: "app", repositorySHA256: sha(CLONE), provider: "forge", repository: "example/app",
      objectFormat: "sha1" }]);
    expect(profile).toMatchObject({ reporterPrincipalId: reporter, ownerPrincipalId: owner, occupantPrincipalId: occupant,
      occupancyEpoch: 3, organizationId, sourceAudience: AUDIENCE, agentKey: "review", profileKey: "", coordinatorProfileId: "review" });
    const [roster] = await db.select().from(bridgeAgents).where(and(eq(bridgeAgents.tenantId, tenantId), eq(bridgeAgents.key, "review")));
    expect(roster).toMatchObject({ boardId: BOARD, stationId, tokenEncrypted: "", enabled: true });
    expect(roster?.credentialSource).toMatchObject({ kind: "station-plane", principalId: occupant, organizationId, audience: AUDIENCE });
    expect(checkpointRuntime(tenantId, BOARD, stationId, "review")).toBeDefined();
    // The clone identity and the worker went to the node, and only there.
    expect(node.profiles.get("review")).toMatchObject({ arguments: [WORKER, "--quiet"], launch: "registered-v1",
      repositories: [{ name: "app", repository: CLONE, base: "main", object_format: "sha1" }] });
  });

  test("one-shot stage profile is unchanged", async () => {
    // Characterization, against main's profile bytes: a stage added with no execution is one-shot,
    // and its stored profile has exactly the fields it always had, with no executor.
    const [row] = await db.select().from(benchStages).where(and(eq(benchStages.tenantId, tenantId), eq(benchStages.name, "review")));
    const stored = must(row, "review row");
    expect(JSON.parse(stored.profile)).toEqual({ version: "agentpod.checkpoint-profile.v1", organizationId,
      sourceTenantId: "tnt_" + suffix.slice(0, 16), sourceOrigin: AUDIENCE, sourceAudience: AUDIENCE, reporterPrincipalId: reporter,
      ownerPrincipalId: owner, occupantPrincipalId: occupant, agentKey: "review", profileKey: "", coordinatorProfileId: "review",
      occupancyEpoch: 3,
      target: { tenant_id: tenantId, board_id: BOARD, agent_id: "agt_" + suffix.slice(0, 12), station_id: stationId, node_id: nodeId,
        host_id: node.host, registry_sha256: node.digest(), coordinator_implementation_sha256: node.coordinator,
        execution_mode: "linux-cgroup-v2", bench_protocol: "superbench.v2", worker_version: "agentpod.superbench-worker.v2",
        worker_sha256: node.worker },
      repositories: [{ name: "app", repositorySHA256: sha(CLONE), provider: "forge", repository: "example/app", objectFormat: "sha1" }],
      checkpointRepository: "app" });
    expect(stored.profile).toBe(canonicalCheckpoint(JSON.parse(stored.profile)));
    expect(Object.keys(JSON.parse(stored.profile))).not.toContain("executor");
    expect(Object.keys(stored)).toContain("keepBench");
    expect((stored as Record<string, unknown>).execution ?? "one-shot").toBe("one-shot");
    expect((stored as Record<string, unknown>).benchNodeId ?? null).toBeNull();
  });

  test("no response, audit row or stored profile carries a clone URL or a worker argument", async () => {
    const list = await (await call("GET", "/stages")).text();
    const stored = JSON.stringify(await db.select().from(benchStages).where(eq(benchStages.tenantId, tenantId)));
    const audits = JSON.stringify(await db.select().from(stationAudit).where(eq(stationAudit.tenantId, tenantId)));
    for (const text of [list, stored, audits]) {
      expect(text).not.toContain(CLONE);
      expect(text).not.toContain(WORKER);
    }
    expect(audits).toContain("bench.registry.set");
  });

  test("list says the node serves each stage exactly as pinned, and names a drifted field", async () => {
    const List = z.object({ stages: z.array(BenchStageView) });
    const { stages } = List.parse(await (await call("GET", "/stages")).json());
    expect(stages.map((s) => [s.name, s.served, s.origin])).toEqual([["legacy", "served", "file"], ["review", "served", "fleet"]]);
    node.worker = "d".repeat(64);
    const drifted = List.parse(await (await call("GET", "/stages")).json());
    expect(drifted.stages[0]).toMatchObject({ served: "drifted", detail: "registry_sha256, worker_sha256" });
    node.worker = "e".repeat(64);
  });

  test("moving a stage to another board is one PATCH: the node gets the selector only, the roster row follows", async () => {
    const before = must(installedFor("review"), "stage profile");
    const res = await call("PATCH", "/stages/review", { boardId: BOARD2 });
    expect(res.status).toBe(200);
    const set = SetParams.parse(must(node.requests.find((r) => r.verb === "bench.registry.set"), "registry write").params);
    expect(Object.keys(must(set.profile, "profile change")).toSorted()).toEqual(["agent_id", "board_id", "id", "station_id", "tenant_id"]);
    expect(node.profiles.get("review")?.repositories[0]?.repository).toBe(CLONE);
    const after = must(installedFor("review"), "moved profile");
    expect(after.target.board_id).toBe(BOARD2);
    expect(after.target.registry_sha256).toBe(node.digest());
    expect(after.target.registry_sha256).not.toBe(before.target.registry_sha256);
    expect(installedFor("legacy")?.target.registry_sha256).toBe(node.digest());
    const [roster] = await db.select().from(bridgeAgents).where(and(eq(bridgeAgents.tenantId, tenantId), eq(bridgeAgents.key, "review")));
    expect(roster?.boardId).toBe(BOARD2);
    expect(checkpointRuntime(tenantId, BOARD, stationId, "review")).toBeUndefined();
    expect(checkpointRuntime(tenantId, BOARD2, stationId, "review")).toBeDefined();
  });

  test("a running loop's next cycle dispatches under the changed stage, with no restart", async () => {
    // What a bridge loop holds: one resolver per roster row, asked at every cycle's start.
    const resolve = checkpointRuntimeResolver(tenantId, BOARD2, stationId, "review");
    const identity = { tenantId, boardId: BOARD2, stationId };
    const first = must(resolve(), "runtime before the change");
    const before = must(await first.port.ready(identity), "ready before the change");
    expect(resolve()).toBe(first);

    // A worker update, then `fleet bench stage set review --repin`: a new profile, same selector.
    node.worker = "a".repeat(64);
    const repinned = await call("PATCH", "/stages/review", { repin: true });
    expect(repinned.status).toBe(200);
    // The reply names this stage's own re-pinned fields, not only the other stages it moved.
    const PinChange = z.object({ from: z.string(), to: z.string() });
    const { changed, otherStagesRepinned } = z.object({ changed: z.record(z.string(), PinChange),
      otherStagesRepinned: z.array(z.string()) }).parse(await repinned.json());
    expect(Object.keys(changed).toSorted()).toEqual(["registry_sha256", "worker_sha256"]);
    // The other stage on the node (adopted from the file) moved to the new digest with it.
    expect(otherStagesRepinned).toEqual(["legacy"]);
    expect(changed.worker_sha256).toEqual({ from: "e".repeat(64), to: "a".repeat(64) });
    // The runtime kept from before refuses as stale; that is what a loop built once was stuck on.
    expect(await first.port.current(before)).toBe(false);
    const next = must(resolve(), "runtime after the change");
    expect(next).not.toBe(first);
    const after = must(await next.port.ready(identity), "ready after the change");
    expect(after.workerSHA256).toBe("a".repeat(64));
    expect(await next.port.current(after)).toBe(true);
  });

  test("a stage's benches are cleared by the hub unless it is set --keep-bench, and a re-pin keeps the choice", async () => {
    const List = z.object({ stages: z.array(BenchStageView) });
    const keep = async () => List.parse(await (await call("GET", "/stages")).json()).stages.find((st) => st.name === "review")?.keepBench;
    // The reply's `changed` names the flip, as it names a pin: it answered `changed: {}`.
    const Changed = z.object({ changed: z.record(z.string(), z.object({ from: z.unknown(), to: z.unknown() })) });
    const set = async (name: string, body: Record<string, unknown>) => {
      const res = await call("PATCH", `/stages/${name}`, body);
      expect(res.status).toBe(200);
      return Changed.parse(await res.json()).changed;
    };
    expect(await keep()).toBe(false);
    expect(await keepFor(must(installedFor("review"), "review"))).toBe(false);
    expect((await set("review", { keepBench: true })).keepBench).toEqual({ from: false, to: true });
    expect(await keep()).toBe(true);
    expect(await keepFor(must(installedFor("review"), "review"))).toBe(true);
    // Another stage's write re-pins this one and leaves its choice alone.
    expect(await set("legacy", { refresh: true })).not.toHaveProperty("keepBench");
    expect(await keep()).toBe(true);
    expect((await set("review", { keepBench: false })).keepBench).toEqual({ from: true, to: false });
    expect(await keep()).toBe(false);
    // Asked for what it already is, nothing flipped and nothing is claimed.
    expect(await set("review", { keepBench: false })).not.toHaveProperty("keepBench");
    // A stage served only from the profile file has no row: it reclaims, the default.
    expect(await keepFor({ ...must(installedFor("review"), "review"), coordinatorProfileId: "file-only" })).toBe(false);
  });

  test("a stage's task timeout: 30 minutes by default, set within 5 to 60 minutes, read at the claim, never replacing the profile", async () => {
    const List = z.object({ stages: z.array(BenchStageView) });
    const listed = async () => List.parse(await (await call("GET", "/stages")).json()).stages.find((st) => st.name === "review")?.taskTimeoutSeconds;
    const Changed = z.object({ changed: z.record(z.string(), z.object({ from: z.unknown(), to: z.unknown() })) });
    expect(await listed()).toBe(1800);
    expect(await stageTaskTimeoutSeconds(must(installedFor("review"), "review"))).toBe(1800);
    const resolve = checkpointRuntimeResolver(tenantId, BOARD2, stationId, "review");
    const runtime = must(resolve(), "runtime before the change");
    const profile = canonicalCheckpoint(must(installedFor("review"), "review"));

    const res = await call("PATCH", "/stages/review", { taskTimeoutSeconds: 2700 });
    expect(res.status).toBe(200);
    expect(Changed.parse(await res.json()).changed.taskTimeoutSeconds).toEqual({ from: 1800, to: 2700 });
    expect(await listed()).toBe(2700);
    // What the next claim's task carries.
    expect(await stageTaskTimeoutSeconds(must(installedFor("review"), "review"))).toBe(2700);
    // The profile is untouched, so an attempt already running is not superseded and the loop keeps its runtime.
    expect(canonicalCheckpoint(must(installedFor("review"), "review"))).toBe(profile);
    expect(resolve()).toBe(runtime);
    // Another stage's write leaves it alone, and asking for what it is changes nothing.
    await call("PATCH", "/stages/legacy", { refresh: true });
    expect(await listed()).toBe(2700);
    expect(Changed.parse(await (await call("PATCH", "/stages/review", { taskTimeoutSeconds: 2700 })).json()).changed)
      .not.toHaveProperty("taskTimeoutSeconds");

    // Outside the bounds, or not whole seconds: refused before the node is asked, and nothing changes.
    const asked = node.requests.length;
    for (const taskTimeoutSeconds of [299, 3601, 0, 1800.5, "1800"]) {
      expect((await call("PATCH", "/stages/review", { taskTimeoutSeconds })).status).toBe(400);
    }
    expect((await call("POST", "/stages", addBody({ name: "too-long", taskTimeoutSeconds: 7200 }))).status).toBe(400);
    expect(node.requests.length).toBe(asked);
    expect(await listed()).toBe(2700);
    // The table holds the bounds too.
    const where = and(eq(benchStages.tenantId, tenantId), eq(benchStages.name, "review"));
    expect(await refused(db.update(benchStages).set({ taskTimeoutSeconds: 3601 }).where(where))).toBe(true);
    expect(await refused(db.update(benchStages).set({ taskTimeoutSeconds: 299 }).where(where))).toBe(true);

    // The doctor names it.
    const line = (await doctorChecks("review")).find((c) => c.check === "stage: task timeout");
    expect(line).toMatchObject({ ok: true });
    expect(line?.detail).toContain("45 minutes for one card's task");
    expect((await call("PATCH", "/stages/review", { taskTimeoutSeconds: 1800 })).status).toBe(200);
    // A stage served only from the profile file has no row: the default.
    expect(await stageTaskTimeoutSeconds({ ...must(installedFor("review"), "review"), coordinatorProfileId: "file-only" })).toBe(1800);
  });

  test("a stage whose cards choose: claims ask for v2, and the printed policy is its cardCheckpointPolicy", async () => {
    // The policy is printed under the SuperPipeline stage field it goes in, because a person copies
    // the key with the value: a v2 policy under `checkpointPolicy` lands where SuperPipeline refuses it.
    const Policy = z.object({ version: z.string() }).loose();
    const Reply = z.object({ checkpointPolicy: Policy.optional(), cardCheckpointPolicy: Policy.optional(),
      nextSteps: z.array(z.string()), stage: BenchStageView });
    const on = Reply.parse(await (await call("PATCH", "/stages/review", { cardsChoose: true, defaultRepositories: ["app"] })).json());
    expect(on.cardCheckpointPolicy).toMatchObject({ version: "superpipeline.checkpoint-policy.v2", repositorySelection: "card",
      defaultRepositories: ["app"], repositories: [{ name: "app", provider: "forge", repository: "example/app" }], checkpointRepository: "app" });
    expect(on.checkpointPolicy).toBeUndefined();
    expect(on.stage).toMatchObject({ cardsChoose: true, defaultRepositories: ["app"] });
    const step = on.nextSteps.find((s) => s.includes("set the stage's"));
    expect(step).toContain("set the stage's cardCheckpointPolicy to the cardCheckpointPolicy above");
    expect(step).toContain('"checkpointPolicy": null');
    // The doctor names it the same way, in its report and in its manual step.
    const doctor = z.object({ manual: z.array(z.string()), checkpointPolicy: Policy.optional(), cardCheckpointPolicy: Policy.optional() })
      .parse(await (await call("GET", "/doctor?stage=review")).json());
    expect(doctor.cardCheckpointPolicy?.version).toBe("superpipeline.checkpoint-policy.v2");
    expect(doctor.checkpointPolicy).toBeUndefined();
    expect(doctor.manual.join("\n")).toContain("(see cardCheckpointPolicy)");
    expect(must(installedFor("review"), "card profile")).toMatchObject({ repositorySelection: "card", defaultRepositories: ["app"] });
    expect(checkpointRuntime(tenantId, BOARD2, stationId, "review")?.port.choosesRepositories).toBe(true);
    // The node's registry keeps the allow-list as it was: the choice is per prepare.
    expect(node.profiles.get("review")?.repositories.map((r) => r.name)).toEqual(["app"]);

    const off = Reply.parse(await (await call("PATCH", "/stages/review", { cardsChoose: false })).json());
    expect(off.checkpointPolicy?.version).toBe("superpipeline.checkpoint-policy.v1");
    expect(off.cardCheckpointPolicy).toBeUndefined();
    expect(off.nextSteps.join("\n")).toContain("set the stage's checkpointPolicy to the checkpointPolicy above");
    expect(off.stage.cardsChoose).toBe(false);
    const fixed = must(installedFor("review"), "fixed profile");
    expect(fixed.repositorySelection).toBeUndefined();
    expect(fixed.defaultRepositories).toBeUndefined();
    expect(checkpointRuntime(tenantId, BOARD2, stationId, "review")?.port.choosesRepositories).toBeUndefined();
    // A default without per-card choice is refused before the node is asked.
    node.requests = [];
    expect((await call("PATCH", "/stages/review", { defaultRepositories: ["app"] })).status).toBe(400);
    expect(node.requests).toEqual([]);
  });

  test("a stage taken over from the file becomes the table's", async () => {
    const res = await call("PATCH", "/stages/legacy", { refresh: true });
    expect(res.status).toBe(200);
    const [row] = await db.select().from(benchStages).where(and(eq(benchStages.tenantId, tenantId), eq(benchStages.name, "legacy")));
    expect(row?.origin).toBe("fleet");
  });

  test("a node refusal changes nothing on the hub", async () => {
    const before = JSON.stringify(installedCheckpointProfiles());
    node.refuse = "invalid: the new registry would not validate (invalid); nothing was written";
    const res = await call("PATCH", "/stages/review", { checkpointRepository: "app" });
    expect(res.status).toBe(502);
    expect(z.object({ error: z.string() }).parse(await res.json()).error).toContain("nothing was written");
    expect(JSON.stringify(installedCheckpointProfiles())).toBe(before);
    const dup = await call("POST", "/stages", addBody({ name: "review" }));
    expect(dup.status).toBe(409);
  });

  test("the request grammar refuses a half stage before anything is asked", async () => {
    for (const body of [addBody({ worker: undefined }), addBody({ checkpointRepository: "docs" }),
      addBody({ repositories: [{ name: "app", provider: "forge", repository: "example/app" }] }), { ...addBody(), token: "spa_x" }]) {
      const res = await call("POST", "/stages", body);
      expect(res.status).toBe(400);
    }
    expect(node.requests).toHaveLength(0);
  });
});

const Doctor = z.object({ ok: z.boolean(), checks: z.array(BenchDoctorCheck) });
const doctorChecks = async (stage: string) => Doctor.parse(await (await call("GET", `/doctor?stage=${stage}`)).json()).checks;

describe("fleet bench doctor", () => {
  test("passes every check for a served stage and prints what stays manual", async () => {
    await db.update(bridgeAgents).set({ mcpTokenEncrypted: "fixture-ciphertext" })
      .where(and(eq(bridgeAgents.tenantId, tenantId), eq(bridgeAgents.key, "review")));
    const Report = Doctor.extend({ manual: z.array(z.string()),
      checkpointPolicy: z.object({ nodeId: z.string(), reporterPrincipalId: z.string() }).loose() });
    const first = Report.parse(await (await call("GET", "/doctor?stage=review")).json());
    // The board holds the policy the doctor prints: then nothing is left to fix.
    for (const b of [BOARD, BOARD2]) boards.set(b, [{ key: "stg_review", checkpointPolicy: first.checkpointPolicy }]);
    const report = Report.parse(await (await call("GET", "/doctor?stage=review")).json());
    expect(report.checks.filter((c) => c.ok !== true)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.manual.join("\n")).toContain("SuperPipeline");
    expect(report.checkpointPolicy).toMatchObject({ nodeId, reporterPrincipalId: reporter });
  });

  test("fails the service grant and the stage's node target, each with a next step", async () => {
    serviceScope = "checkpoints:read";
    node.coordinator = "0".repeat(64);
    try {
      const report = Doctor.parse(await (await call("GET", "/doctor?stage=review")).json());
      expect(report.ok).toBe(false);
      const failed = Object.fromEntries(report.checks.filter((c) => c.ok === false).map((c) => [c.check, c]));
      expect(failed["service grant: checkpoint scopes"]?.detail).toBe("missing scope checkpoints:submit");
      expect(failed["service grant: checkpoint scopes"]?.next).toContain("Accounts");
      expect(failed["stage: node serves it"]?.detail).toContain("coordinator_implementation_sha256");
      // Moved installed bytes are fixed by a repin, not a refresh.
      expect(failed["stage: node serves it"]?.next).toBe("If the worker or node update was intended: fleet bench stage set review --repin");
    } finally {
      serviceScope = "checkpoints:submit checkpoints:read";
      node.coordinator = "f".repeat(64);
    }
  });

  test("before a repin the node serves nothing, and the next step is the repin", async () => {
    node.problem = "coordinator_pin";
    try {
      const report = Doctor.parse(await (await call("GET", "/doctor?stage=review")).json());
      const line = must(report.checks.find((c) => c.check === "stage: node serves it"), "served line");
      expect(line).toMatchObject({ ok: false, detail: "the node's registry is not served (coordinator_pin)",
        next: "If the worker or node update was intended: fleet bench stage set review --repin" });
    } finally { node.problem = ""; }
  });

  test("a stage adopted from the file has no SuperPipeline stage id: a warning that names the flag", async () => {
    const report = Doctor.parse(await (await call("GET", "/doctor?stage=legacy")).json());
    const line = must(report.checks.find((c) => c.check === "stage: SuperPipeline stage"), "stage id line");
    expect(line).toMatchObject({ ok: null, warn: true, next: "fleet bench stage set legacy --stage-id STAGE_ID" });
    const review = Doctor.parse(await (await call("GET", "/doctor?stage=review")).json());
    expect(review.checks.find((c) => c.check === "stage: SuperPipeline stage")).toMatchObject({ ok: true, detail: "stg_review" });
  });

  test("a station with no stage yet is checked too", async () => {
    const res = await call("GET", `/doctor?station=${stationId}`);
    expect(res.status).toBe(200);
    const report = Doctor.parse(await res.json());
    expect(report.checks.map((c) => c.check)).toContain("benchd: storage");
    expect((await call("GET", "/doctor")).status).toBe(400);
    expect((await call("GET", "/doctor?stage=missing")).status).toBe(404);
  });
});

describe("removing a stage", () => {
  test("rm removes the node's profile and the hub's, keeps the roster row, and re-pins the rest", async () => {
    const res = await call("DELETE", "/stages/review");
    expect(res.status).toBe(200);
    expect(node.profiles.has("review")).toBe(false);
    expect(installedFor("review")).toBeUndefined();
    expect(installedFor("legacy")?.target.registry_sha256).toBe(node.digest());
    const [roster] = await db.select().from(bridgeAgents).where(and(eq(bridgeAgents.tenantId, tenantId), eq(bridgeAgents.key, "review")));
    expect(roster).toBeDefined();
    expect((await call("DELETE", "/stages/review")).status).toBe(404);
  });
});

/** Whether the database refused a write. */
async function refused(write: PromiseLike<unknown>): Promise<boolean> {
  try { await write; return false; } catch { return true; }
}

describe("a remote stage", () => {
  const BOARD3 = "brd_" + hex(16), BOARD4 = "brd_" + hex(16);
  const remoteBody = (over: Record<string, unknown> = {}) => addBody({ name: "remote-review", boardId: BOARD3, stationId: remoteStationId,
    worker: undefined, execution: "remote", benchNodeId: nodeId, ...over });
  const Refusal = z.object({ error: z.string(), code: z.string().optional() });
  // The capabilities are written to the row directly: the contract's hello parse names them only
  // once the node verbs behind them ship.
  const capabilities = setNodeCapabilities;
  const benchCaps = ["posture", "frames.large", "bench.registry.manage"];

  beforeAll(async () => {
    await db.insert(nodes).values({ id: agentNodeId, tenantId, userId: owner, name: "agent", hostname: "agent", os: "linux", arch: "amd64",
      secretHash: "x", status: "online", lastSeenAt: new Date() });
    await capabilities(agentNodeId, ["posture", "bench.remote.attach"]);
    await db.insert(stations).values([
      { id: remoteStationId, tenantId, userId: owner, principalId: remoteOccupant, occupancyEpoch: 2, nodeId: agentNodeId,
        stationKey: "hermes:" + suffix, kind: "leaf", displayName: "remote", harness: "hermes", workspacePath: "/agent" },
      { id: plainStationId, tenantId, userId: owner, principalId: plainOccupant, occupancyEpoch: 2, nodeId: agentNodeId,
        stationKey: "opencode:" + suffix, kind: "leaf", displayName: "plain", harness: "opencode", workspacePath: "/agent" },
    ]);
  });
  afterAll(async () => { await capabilities(nodeId, benchCaps); });

  test("remote stage refuses a bench node without bench.remote.credential", async () => {
    await capabilities(nodeId, benchCaps);
    const res = await call("POST", "/stages", remoteBody());
    expect(res.status).toBe(409);
    expect(Refusal.parse(await res.json()).code).toBe("BENCH_NODE_UNSUPPORTED");
    expect(node.requests).toEqual([]);
    expect(await db.select().from(benchStages).where(and(eq(benchStages.tenantId, tenantId), eq(benchStages.name, "remote-review")))).toEqual([]);
  });

  test("remote stage refuses a non-Hermes station", async () => {
    await capabilities(nodeId, [...benchCaps, "bench.remote.credential"]);
    const res = await call("POST", "/stages", remoteBody({ stationId: plainStationId }));
    expect(res.status).toBe(409);
    expect(Refusal.parse(await res.json()).code).toBe("REMOTE_HARNESS_UNSUPPORTED");
    // The station's node must be able to attach its agent, too.
    await capabilities(agentNodeId, ["posture"]);
    try {
      const old = await call("POST", "/stages", remoteBody());
      expect(old.status).toBe(409);
      expect(Refusal.parse(await old.json()).code).toBe("STATION_NODE_UNSUPPORTED");
    } finally { await capabilities(agentNodeId, ["posture", "bench.remote.attach"]); }
    // A bench node outside the workspace is not one.
    expect((await call("POST", "/stages", remoteBody({ benchNodeId: "node_elsewhere" }))).status).toBe(404);
    // The grammar: a remote stage names a bench node and no worker; a one-shot one names no bench node.
    for (const body of [remoteBody({ benchNodeId: undefined }), remoteBody({ worker: { arguments: [WORKER] } }),
      addBody({ name: "x", benchNodeId: nodeId }), remoteBody({ execution: "elsewhere" })])
      expect((await call("POST", "/stages", body)).status).toBe(400);
    expect(node.requests).toEqual([]);
  });

  test("remote stage writes the registry on the bench node with launch remote-v1", async () => {
    const res = await call("POST", "/stages", remoteBody());
    expect(res.status).toBe(201);
    const set = SetParams.parse(must(node.requests.find((r) => r.verb === "bench.registry.set"), "registry write").params);
    const change = must(set.profile, "profile change");
    expect(change).toMatchObject({ id: "remote-review", station_id: remoteStationId, board_id: BOARD3, launch: "remote-v1" });
    expect(change.arguments).toBeUndefined();
    expect(change.environment).toBeUndefined();
    expect(node.profiles.get("remote-review")).toMatchObject({ launch: "remote-v1", arguments: [] });
    // The audit row names the node that was asked: the bench node.
    const audits = await db.select().from(stationAudit).where(and(eq(stationAudit.tenantId, tenantId), eq(stationAudit.stationKey, "hermes:" + suffix)));
    expect(audits.map((a) => a.nodeId)).toEqual([nodeId]);
  });

  test("the doctor checks a remote stage's station Hermes on the agent's own node", async () => {
    // Offline, then too old to ask: one failing line, naming the fix.
    expect((await doctorChecks("remote-review")).find((c) => c.check === "station: Hermes preflight")).toMatchObject({ ok: false });
    const asked: unknown[] = [];
    connectionManager.register(agentNodeId, (message) => {
      if (message.type !== "req" || message.verb !== "bench.remote.preflight") return;
      asked.push(message.params);
      handleNodeMessage(agentNodeId, { type: "res", id: message.id, ok: true, data: { checks: [
        { check: "agentpod-live plugin", ok: true, detail: "installed and enabled" },
        { check: "Hermes ACP and MCP extras", ok: false, detail: "/opt/h/python cannot import mcp", next: "install mcp" },
        { check: "model credential", ok: false, warn: true, detail: "none found", next: "give it a key" },
      ] } });
    });
    try {
      const old = (await doctorChecks("remote-review")).find((c) => c.check === "station: Hermes preflight");
      expect(old).toMatchObject({ ok: false, next: "fleet nodes update" });
      expect(asked).toEqual([]);
      await capabilities(agentNodeId, ["posture", "bench.remote.attach", "bench.remote.preflight"]);
      const checks = await doctorChecks("remote-review");
      expect(asked).toEqual([{ stationId: remoteStationId, stationKey: "hermes:" + suffix }]);
      expect(checks.find((c) => c.check === "station: agentpod-live plugin")).toMatchObject({ ok: true });
      expect(checks.find((c) => c.check === "station: Hermes ACP and MCP extras")).toMatchObject({ ok: false, next: "install mcp" });
      // A check the node cannot be sure of warns; it does not fail the stage.
      expect(checks.find((c) => c.check === "station: model credential")).toMatchObject({ ok: null, warn: true });
      expect(checks.find((c) => c.check === "station: Hermes preflight")).toBeUndefined();
    } finally {
      connectionManager.unregister(agentNodeId);
      await capabilities(agentNodeId, ["posture", "bench.remote.attach"]);
    }
  });

  test("remote stage profile names the executor station and its node", async () => {
    const profile = must(installedFor("remote-review"), "remote profile");
    expect(profile.target).toMatchObject({ node_id: nodeId, station_id: remoteStationId, board_id: BOARD3, registry_sha256: node.digest() });
    expect(profile.executor).toEqual({ execution: "remote", stationId: remoteStationId, nodeId: agentNodeId });
    expect(isRemoteProfile(profile)).toBe(true);
    expect(isRemoteProfile(must(installedFor("legacy"), "legacy"))).toBe(false);
    expect(profile.occupantPrincipalId).toBe(remoteOccupant);
    const [row] = await db.select().from(benchStages).where(and(eq(benchStages.tenantId, tenantId), eq(benchStages.name, "remote-review")));
    expect(row).toMatchObject({ execution: "remote", benchNodeId: nodeId, stationId: remoteStationId });
    // The printed policy keeps the bench node and lists the remote agent's station as its executor.
    const doctor = z.object({ checkpointPolicy: z.object({ nodeId: z.string(), executors: z.array(z.unknown()) }).loose() })
      .parse(await (await call("GET", "/doctor?stage=remote-review")).json());
    expect(doctor.checkpointPolicy).toMatchObject({ nodeId, executors: [{ agentId: "agt_" + suffix.slice(0, 12), stationId: remoteStationId }] });
    const { stages } = z.object({ stages: z.array(BenchStageView) }).parse(await (await call("GET", "/stages")).json());
    expect(stages.find((st) => st.name === "remote-review")).toMatchObject({ execution: "remote", benchNodeId: nodeId, nodeId,
      stationId: remoteStationId, served: "served" });
    expect(stages.find((st) => st.name === "legacy")).toMatchObject({ execution: "one-shot" });
    expect(stages.find((st) => st.name === "legacy")?.benchNodeId).toBeUndefined();
    // Another write on the bench node re-pins it, keeping its executor.
    expect((await call("PATCH", "/stages/legacy", { refresh: true })).status).toBe(200);
    expect(installedFor("remote-review")?.executor).toEqual(profile.executor);
  });

  test("switching execution follows set's repin path, and a one-shot switch needs its worker", async () => {
    // To one-shot on the station's own node: that node holds no registry, so the worker and repositories are both needed.
    expect((await call("PATCH", "/stages/remote-review", { execution: "one-shot" })).status).toBe(400);
    expect((await call("PATCH", "/stages/remote-review", { worker: { arguments: [WORKER] } })).status).toBe(400);
    expect((await call("PATCH", "/stages/remote-review", { benchNodeId: "node_elsewhere" })).status).toBe(404);
    expect(node.requests).toEqual([]);
    // A board move keeps the stage remote and on its bench node.
    const moved = await call("PATCH", "/stages/remote-review", { boardId: BOARD4 });
    expect(moved.status).toBe(200);
    expect(must(installedFor("remote-review"), "moved")).toMatchObject({ target: { board_id: BOARD4, node_id: nodeId },
      executor: { execution: "remote", stationId: remoteStationId, nodeId: agentNodeId } });
    const Changed = z.object({ changed: z.record(z.string(), z.object({ from: z.unknown(), to: z.unknown() })) });
    // The legacy stage on the bench node becomes remote and back: one-shot bytes come back unchanged.
    await capabilities(nodeId, [...benchCaps, "bench.remote.credential", "bench.remote.attach"]);
    const before = must(installedFor("legacy"), "legacy");
    const toRemote = await call("PATCH", "/stages/legacy", { execution: "remote", benchNodeId: nodeId });
    expect(toRemote.status).toBe(200);
    expect(Changed.parse(await toRemote.json()).changed.execution).toEqual({ from: "one-shot", to: "remote" });
    expect(node.profiles.get("legacy")?.launch).toBe("remote-v1");
    expect(installedFor("legacy")?.executor).toEqual({ execution: "remote", stationId, nodeId });
    const back = await call("PATCH", "/stages/legacy", { execution: "one-shot", worker: { arguments: ["/usr/local/libexec/legacy-harness"] } });
    expect(back.status).toBe(200);
    expect(Changed.parse(await back.json()).changed.execution).toEqual({ from: "remote", to: "one-shot" });
    expect(node.profiles.get("legacy")?.launch).toBe("registered-v1");
    const after = must(installedFor("legacy"), "legacy again");
    expect(after.executor).toBeUndefined();
    expect(canonicalCheckpoint({ ...after, target: { ...after.target, registry_sha256: "" } }))
      .toBe(canonicalCheckpoint({ ...before, target: { ...before.target, registry_sha256: "" } }));
    const [row] = await db.select().from(benchStages).where(and(eq(benchStages.tenantId, tenantId), eq(benchStages.name, "legacy")));
    expect(row).toMatchObject({ execution: "one-shot", benchNodeId: null });
  });

  test("migration refuses remote without bench_node_id", async () => {
    const where = and(eq(benchStages.tenantId, tenantId), eq(benchStages.name, "legacy"));
    expect(await refused(db.update(benchStages).set({ execution: "remote" }).where(where))).toBe(true);
    expect(await refused(db.update(benchStages).set({ benchNodeId: nodeId }).where(where))).toBe(true);
    expect(await refused(db.update(benchStages).set({ execution: "elsewhere", benchNodeId: nodeId }).where(where))).toBe(true);
    // Both together is a remote stage.
    expect(await refused(db.update(benchStages).set({ execution: "remote", benchNodeId: nodeId }).where(where))).toBe(false);
    await db.update(benchStages).set({ execution: "one-shot", benchNodeId: null }).where(where);
    const [row] = await db.select().from(benchStages).where(where);
    expect(row).toMatchObject({ execution: "one-shot", benchNodeId: null });
  });

  test("checks-only: a remote stage's own setting, needing a bench node that makes the copy, read at the claim, allowing unchanged", async () => {
    const List = z.object({ stages: z.array(BenchStageView) });
    const listed = async () => List.parse(await (await call("GET", "/stages")).json()).stages.find((st) => st.name === "remote-review");
    const Changed = z.object({ changed: z.record(z.string(), z.object({ from: z.unknown(), to: z.unknown() })) });
    const where = and(eq(benchStages.tenantId, tenantId), eq(benchStages.name, "remote-review"));
    expect((await listed())?.checksOnly).toBe(false);
    expect(await stageChecksOnly(must(installedFor("remote-review"), "remote"))).toBe(false);
    // A bench node that cannot make the copy refuses it, before anything changes.
    await capabilities(nodeId, [...benchCaps, "bench.remote.credential"]);
    const old = await call("PATCH", "/stages/remote-review", { checksOnly: true });
    expect(old.status).toBe(409);
    expect(await old.text()).toContain("bench.remote.checks-only");
    expect((await listed())?.checksOnly).toBe(false);
    // Nor can it be a one-shot stage's, or refuse unchanged.
    expect((await call("PATCH", "/stages/legacy", { checksOnly: true })).status).toBe(400);
    expect((await call("POST", "/stages", addBody({ name: "one-shot-check", checksOnly: true }))).status).toBe(400);
    await capabilities(nodeId, [...benchCaps, "bench.remote.credential", "bench.remote.checks-only"]);
    expect((await call("PATCH", "/stages/remote-review", { checksOnly: true, allowUnchanged: false })).status).toBe(400);
    const profile = canonicalCheckpoint(must(installedFor("remote-review"), "remote"));
    const on = await call("PATCH", "/stages/remote-review", { checksOnly: true });
    expect(on.status).toBe(200);
    const changed = Changed.parse(await on.json()).changed;
    expect(changed.checksOnly).toEqual({ from: false, to: true });
    // It settles the writer's checkpoint unchanged: the printed policy allows that.
    expect((await listed())).toMatchObject({ checksOnly: true, allowUnchanged: true });
    expect(await stageChecksOnly(must(installedFor("remote-review"), "remote"))).toBe(true);
    // Not a pin: the profile is untouched, so a running attempt keeps what it was claimed with.
    expect(canonicalCheckpoint(must(installedFor("remote-review"), "remote"))).toBe(profile);
    expect((await doctorChecks("remote-review")).find((c) => c.check === "stage: checks only")).toMatchObject({ ok: true });
    // The table holds the rule too: only a remote stage checks only.
    expect(await refused(db.update(benchStages).set({ checksOnly: true }).where(and(eq(benchStages.tenantId, tenantId),
      eq(benchStages.name, "legacy"))))).toBe(true);
    const off = await call("PATCH", "/stages/remote-review", { checksOnly: false });
    expect(Changed.parse(await off.json()).changed.checksOnly).toEqual({ from: true, to: false });
    expect((await db.select().from(benchStages).where(where))[0]?.checksOnly).toBe(false);
  });

  test("rm removes a remote stage from its bench node", async () => {
    expect((await call("DELETE", "/stages/remote-review")).status).toBe(200);
    expect(node.profiles.has("remote-review")).toBe(false);
    expect(installedFor("remote-review")).toBeUndefined();
  });
});

/** The profile changes the node was sent since the last reset. */
const changes = () => node.requests.filter((r) => r.verb === "bench.registry.set")
  .map((r) => must(SetParams.parse(r.params).profile, "profile change"));
/** The doctor's "stage: hub pins" line for the `named` stage. */
const namedPins = async () => must((await doctorChecks("named")).find((c) => c.check === "stage: hub pins"), "pins line");

describe("a stage names its agent principal", () => {
  const BOARD5 = "brd_" + hex(16), BOARD6 = "brd_" + hex(16);
  const caps = ["posture", "frames.large", "bench.registry.manage"];
  afterAll(async () => {
    node.takesPrincipals = false;
    await setNodeCapabilities(nodeId, caps);
  });

  test("a node that predates principals is sent none", async () => {
    await setNodeCapabilities(nodeId, caps);
    const res = await call("POST", "/stages", addBody({ name: "no-principal", boardId: BOARD5 }));
    expect(res.status).toBe(201);
    expect(changes().map((c) => c.principal_id)).toEqual([undefined]);
    expect((await call("DELETE", "/stages/no-principal")).status).toBe(200);
  });

  test("stage add sends the occupant as principal_id", async () => {
    node.takesPrincipals = true;
    await setNodeCapabilities(nodeId, [...caps, "bench.registry.principal"]);
    const res = await call("POST", "/stages", addBody({ name: "named", boardId: BOARD6 }));
    expect(res.status).toBe(201);
    expect(changes()).toEqual([expect.objectContaining({ id: "named", principal_id: occupant })]);
    expect(node.profiles.get("named")?.principal_id).toBe(occupant);
    expect(installedFor("named")?.target.registry_sha256).toBe(node.digest());
  });

  test("repin sends it for every served stage", async () => {
    // The legacy stage was added before the node took principals: its profile names none.
    expect(node.profiles.get("legacy")?.principal_id).toBeUndefined();
    const res = await call("PATCH", "/stages/named", { repin: true });
    expect(res.status).toBe(200);
    const sent = changes();
    expect(sent[0]).toMatchObject({ id: "named", principal_id: occupant });
    // The other stage gets its selector and its pinned occupant only, nothing else.
    const legacy = must(sent.find((c) => c.id === "legacy"), "legacy change");
    expect(legacy).toEqual({ id: "legacy", tenant_id: tenantId, board_id: LEGACY_BOARD, agent_id: "agt_legacy01", station_id: stationId,
      principal_id: occupant });
    for (const p of node.profiles.values()) expect(p.principal_id).toBe(occupant);
    // One write for the legacy stage, audited under its own tenant and station.
    const audits = (await db.select().from(stationAudit).where(and(eq(stationAudit.tenantId, tenantId), eq(stationAudit.verb, "bench.registry.set"))))
      .filter((r) => (r.paramsSummary as { action?: string }).action === "principal");
    expect(audits.map((r) => [r.stationKey, r.nodeId])).toEqual([["bench:" + suffix, nodeId]]);
    // Every stage on the node is pinned to the node's last digest.
    expect(installedFor("named")?.target.registry_sha256).toBe(node.digest());
    expect(installedFor("legacy")?.target.registry_sha256).toBe(node.digest());
    // A second repin finds nothing to name.
    node.requests = [];
    expect((await call("PATCH", "/stages/named", { repin: true })).status).toBe(200);
    expect(changes().map((c) => c.id)).toEqual(["named"]);
  });

  test("doctor reports principal drift after the station is re-staffed", async () => {
    expect((await namedPins()).detail).not.toContain("principal");
    const next = "prn_" + hex(20);
    await db.update(stations).set({ principalId: next }).where(eq(stations.id, stationId));
    try {
      const line = await namedPins();
      expect(line.ok).toBe(false);
      expect(line.detail).toContain("principal");
      expect(line.next).toBe("fleet bench stage set named --refresh");
    } finally {
      await db.update(stations).set({ principalId: occupant }).where(eq(stations.id, stationId));
    }
    expect((await call("DELETE", "/stages/named")).status).toBe(200);
  });
});
