/**
 * `fleet bench stage add|set|list|rm`: one bench stage set up from the hub, with no database edit,
 * no hand-written JSON, no digest computed by hand and no restart.
 *
 * A stage is two records that must agree: the node's private registry profile (repositories with
 * their clone identities, the worker command, the launch) and the hub's checkpoint profile (the
 * pins every claim is checked against). `add` and `set` write the node's half first, through
 * `bench.registry.set`, and build the hub's half from the node's own reply: its target, its
 * `registry_sha256` and its repository digests. Then the selection snapshot is reinstalled.
 *
 * Safety is where it was. Every route is a workspace owner's or admin's (the admin guard), every
 * node write is audited before the node is asked, the clone identities and arguments are never
 * stored or echoed, and every claim still runs the full current-authority check before an effect.
 * An attempt already running keeps its retained authority; a changed pin retires it through the
 * existing `authority.changed` / `stale_owner` paths.
 *
 * A stage's execution is `one-shot` (the bench host's node runs the stage's worker as one task) or
 * `remote` (the station's agent works in the card's bench from its own node). A remote stage's
 * registry profile lives on its bench node (`benchNodeId`, launch `remote-v1`), not the station's.
 *
 * A node's registry digest covers every profile it serves, so a write changes the target of each
 * stage on that node. Every other stage row on the node is re-pinned to the node's new target in
 * the same write, and a profile still coming from the legacy file is adopted into the table then.
 */
import { and, eq } from "drizzle-orm";
import type {
  BenchRegistryProfileView,
  BenchRegistryStatus,
  BenchStageAddRequest,
  BenchStageRepository,
  BenchStageSetRequest,
  BenchStageView,
  BenchStageWorker,
} from "@agentpod/contract";
import { BENCH_STAGE_TASK_TIMEOUT_DEFAULT_SECONDS, NodeCapability } from "@agentpod/contract";

import { db } from "../../db/drizzle";
import { bridgeAgents } from "../../db/schema/bridge";
import { nodes } from "../../db/schema/nodes";
import { stations } from "../../db/schema/stations";
import { tenants } from "../../db/schema/tenants";
import { tenantScope } from "../../db/tenant-scope";
import { recordAudit } from "../audit";
import { deploymentSuperpipelineAudience } from "./credential-audience";
import { ensureBridgeDispatchGrant } from "./dispatch-grant";
import { checkStationPlaneSwitch, createBridgeAgent, restorePreviousToken, updateBridgeAgent, type RestoreTokenRefusal } from "./roster";
import { CheckpointRefused, isRemoteProfile, normalizeRosterProfileKey, parseCheckpointProfile, type CheckpointProfile } from "./checkpoint-profile";
import { installedFileCheckpointProfiles } from "./checkpoint-profiles";
import { nodeRegistryRemove, nodeRegistrySet, nodeRegistryStatus, type NodeAnswer, type NodeProfileChange } from "./bench-node";
import { deleteStage, readStage, readStages, reloadStageProfiles, serialised, upsertStage, type StoredStage } from "./bench-stage-store";
import { serviceGrant } from "./bench-service-grant";
import { mergedStagePolicy, printedPolicy, type MergedStagePolicy } from "./bench-stage-policy";

export interface StageResult {
  status: 200 | 201 | 400 | 404 | 409 | 502;
  body: Record<string, unknown>;
}

/** A refusal with an operator sentence, and for some a fixed `code`, raised before anything is written. */
class StageRefusal extends Error {
  constructor(readonly status: 400 | 404 | 409 | 502, message: string, readonly code?: string) {
    super(message);
  }
}

const refuse = (status: 400 | 404 | 409 | 502, message: string, code?: string): never => {
  throw new StageRefusal(status, message, code);
};

async function guarded(work: () => Promise<StageResult>): Promise<StageResult> {
  try {
    return await serialised(work);
  } catch (error) {
    if (error instanceof StageRefusal) return { status: error.status, body: { error: error.message, ...(error.code ? { code: error.code } : {}) } };
    throw error;
  }
}

// ─── facts the hub derives ───────────────────────────────────────────────────

interface StationFacts {
  id: string; nodeId: string; stationKey: string; principalId: string; ownerPrincipalId: string; occupancyEpoch: number;
  harness: string;
}

async function stationFacts(tenantId: string, stationId: string): Promise<StationFacts> {
  const [s] = await db.select().from(stations).where(tenantScope(stations, tenantId, eq(stations.id, stationId)));
  if (!s) return refuse(404, "no such station in this workspace");
  if (!s.principalId)
    return refuse(409, "the station has no occupant: staff it with its agent principal first (fleet staff), then add the stage");
  return { id: s.id, nodeId: s.nodeId, stationKey: s.stationKey, principalId: s.principalId, ownerPrincipalId: s.userId,
    occupancyEpoch: s.occupancyEpoch, harness: s.harness };
}

// ─── where the stage runs ────────────────────────────────────────────────────

/** Advertised by a bench host's node that can issue remote bench credentials (launch `remote-v1`). */
const BENCH_REMOTE_CREDENTIAL = NodeCapability.enum["bench.remote.credential"];
/** Advertised by an agent's node that can point its station's harness at a remote bench. */
// Typed, so a name the contract's NodeCapability does not know fails to compile.
const BENCH_REMOTE_ATTACH: NodeCapability = "bench.remote.attach";
/** Advertised by a bench host's node that gives a checks-only stage its own copy of the card's bench. */
const BENCH_REMOTE_CHECKS_ONLY: NodeCapability = "bench.remote.checks-only";
/**
 * Advertised by a node whose registry profiles name their stage's agent principal (`principal_id`), which it
 * passes to benchd. A node without it refuses a change that names one, so it is sent only to a node that says so.
 */
export const BENCH_REGISTRY_PRINCIPAL: NodeCapability = "bench.registry.principal";

interface Placement {
  /** The node that serves the stage's registry profile: the station's own, or a remote stage's bench node. */
  registryNode: string;
  executor?: NonNullable<CheckpointProfile["executor"]>;
}

async function capabilitiesOf(tenantId: string, nodeId: string): Promise<string[] | undefined> {
  const [n] = await db.select({ capabilities: nodes.capabilities }).from(nodes)
    .where(and(eq(nodes.tenantId, tenantId), eq(nodes.id, nodeId)));
  return n ? (Array.isArray(n.capabilities) ? n.capabilities : []) : undefined;
}

/** A one-shot stage runs on its station's node; a remote one is refused unless both nodes and the harness can do it. */
async function placementFor(tenantId: string, station: StationFacts, benchNodeId: string | undefined): Promise<Placement> {
  if (benchNodeId === undefined) return { registryNode: station.nodeId };
  const bench = await capabilitiesOf(tenantId, benchNodeId) ?? refuse(404, `no node ${benchNodeId} in this workspace`);
  if (!bench.includes(BENCH_REMOTE_CREDENTIAL))
    refuse(409, `the bench node ${benchNodeId} cannot issue remote bench credentials (it does not advertise ` +
      `${BENCH_REMOTE_CREDENTIAL}); update it (fleet nodes update) and retry`, "BENCH_NODE_UNSUPPORTED");
  if (!(await capabilitiesOf(tenantId, station.nodeId) ?? []).includes(BENCH_REMOTE_ATTACH))
    refuse(409, `the station's node ${station.nodeId} cannot attach its agent to a remote bench (it does not advertise ` +
      `${BENCH_REMOTE_ATTACH}); update it (fleet nodes update) and retry`, "STATION_NODE_UNSUPPORTED");
  if (station.harness !== "hermes")
    refuse(409, `a remote stage needs a Hermes station; this station runs ${station.harness}`, "REMOTE_HARNESS_UNSUPPORTED");
  return { registryNode: benchNodeId, executor: { execution: "remote", stationId: station.id, nodeId: station.nodeId } };
}

/** The `principal_id` part of a stage's node change: the station's occupant, when the node takes it. */
async function principalChange(tenantId: string, nodeId: string, principalId: string): Promise<Pick<NodeProfileChange, "principal_id">> {
  return (await capabilitiesOf(tenantId, nodeId) ?? []).includes(BENCH_REGISTRY_PRINCIPAL) ? { principal_id: principalId } : {};
}

/**
 * A checks-only stage's bench node must make the copy it works in (SuperBench `recover`); a node that
 * predates it would hand the agent the writer's own tree, so the write is refused instead.
 */
async function requireChecksOnlyNode(tenantId: string, benchNodeId: string): Promise<void> {
  if (!(await capabilitiesOf(tenantId, benchNodeId) ?? []).includes(BENCH_REMOTE_CHECKS_ONLY))
    refuse(409, `the bench node ${benchNodeId} cannot give a checks-only stage its own copy of the card's bench (it does not ` +
      `advertise ${BENCH_REMOTE_CHECKS_ONLY}); update it (fleet nodes update) and retry`, "BENCH_NODE_UNSUPPORTED");
}

async function organizationOf(tenantId: string): Promise<string> {
  const [t] = await db.select({ externalId: tenants.externalId, externalSource: tenants.externalSource })
    .from(tenants).where(eq(tenants.id, tenantId));
  if (t?.externalSource !== "org-plane" || !t.externalId)
    return refuse(409, "this workspace is not mapped to the organization plane, so it has no checkpoint authority");
  return t.externalId;
}

function audience(): string {
  return deploymentSuperpipelineAudience() ??
    refuse(409, "SUPERPIPELINE_BASE_URL is not an https origin on this hub, so it has no SuperPipeline audience");
}

async function reporter(at: string): Promise<string> {
  const grant = await serviceGrant(at);
  if (!grant.ok)
    return refuse(502, `the hub could not read its own service grant at ${at} (${grant.error}); ` +
      "`fleet bench doctor` reports the same check");
  return grant.sub;
}

/** The SuperPipeline tenant, from the request or from this workspace's other stages. */
function sourceTenant(tenantId: string, given: string | undefined, stages: StoredStage[]): string {
  if (given) return given;
  const known = [...stages.map((s) => s.profile), ...installedFileCheckpointProfiles()]
    .find((p) => p.target.tenant_id === tenantId)?.sourceTenantId;
  return known ?? refuse(400, "--source-tenant is required for this workspace's first stage (its SuperPipeline tnt_ id)");
}

/**
 * The bridge row the stage will dispatch through, and what `add` must do to it: nothing (a source
 * row), create it, or switch a token row to station-plane sign-in. Writes nothing.
 *
 * A create or a switch is checked here, before the node or the roster is touched, exactly as the
 * switch will check it: the occupant, the organization and a trial exchange of the occupant's grant
 * at this hub's audience, which names any missing `claim` or `run` scope. A switched row stops
 * claiming the board's ordinary cards with its token, so a grant that cannot be spent refuses the
 * whole `add` and changes nothing.
 */
interface RosterPlan { key: string; profileKey: string | null; action: "keep" | "create" | "switch" }

async function rosterPlan(tenantId: string, name: string, stationId: string, boardId: string, bridgeKey?: string): Promise<RosterPlan> {
  const rows = await db.select().from(bridgeAgents)
    .where(and(eq(bridgeAgents.tenantId, tenantId), eq(bridgeAgents.stationId, stationId)));
  const row = bridgeKey ? rows.find((r) => r.key === bridgeKey) : rows.find((r) => r.boardId === boardId);
  if (bridgeKey && row && row.boardId !== boardId)
    return refuse(409, `roster row ${bridgeKey} claims from another board; give another --bridge-key or move it with fleet bridge set`);
  if (row?.credentialSource) return { key: row.key, profileKey: row.profileKey, action: "keep" };
  const key = row?.key ?? bridgeKey ?? name;
  const check = await checkStationPlaneSwitch(tenantId, stationId);
  if (!check.ok)
    return refuse(409, `the stage's roster row ${key} ${row ? "cannot switch" : "cannot be made"} to station-plane sign-in, ` +
      `so nothing was changed (fleet bridge switch-check lists every token row): ${check.error}`, "ROSTER_SWITCH_REFUSED");
  return { key, profileKey: row?.profileKey ?? null, action: row ? "switch" : "create" };
}

/** Carry out the plan, once the node serves the stage. The switch keeps the row's token aside (`restorePreviousToken`). */
async function applyRoster(userId: string, tenantId: string, plan: RosterPlan, stationId: string, boardId: string) {
  try {
    if (plan.action === "create")
      await createBridgeAgent({ tenantId, key: plan.key, boardId, stationId, createdBy: userId,
        credentialSource: { version: 1, kind: "station-plane" }, enabled: true });
    else if (plan.action === "switch")
      await updateBridgeAgent(tenantId, plan.key, { credentialSource: { version: 1, kind: "station-plane" } });
  } catch (error) {
    return refuse(400, `the stage's roster row: ${error instanceof Error ? error.message : String(error)}`);
  }
  const [row] = await db.select().from(bridgeAgents).where(and(eq(bridgeAgents.tenantId, tenantId), eq(bridgeAgents.key, plan.key)));
  if (!row) return refuse(502, "the stage's roster row was not stored");
  if (row.enabled) await ensureBridgeDispatchGrant(tenantId, stationId);
  return row;
}

// ─── node half ───────────────────────────────────────────────────────────────

function nodeRepositories(repos: BenchStageRepository[]) {
  return repos.map((r) => ({ name: r.name, repository: r.cloneUrl, ...(r.base ? { base: r.base } : {}),
    object_format: r.objectFormat ?? "sha1" }));
}

function nodeWorker(worker: BenchStageWorker | undefined, placement: Placement): Partial<NodeProfileChange> {
  // A remote stage runs no worker: the bench node only leases, attaches and finishes.
  if (placement.executor) return { launch: "remote-v1" };
  if (!worker) return {};
  return { arguments: worker.arguments, environment: worker.environment ?? {},
    launch: worker.launch === "grouped" ? "" : "registered-v1" };
}

function expectAnswer(answer: NodeAnswer): BenchRegistryStatus {
  if (answer.ok) return answer.status;
  return refuse(answer.soft ? 409 : 502, `the node refused or could not be asked: ${answer.error}; nothing was changed on the hub`);
}

// ─── hub half ────────────────────────────────────────────────────────────────

interface PublicRepository { name: string; provider: "forge" | "github"; repository: string }

/** Whether each card chooses its repositories from the stage's allow-list, and its default. */
interface StageChoice { cardsChoose: boolean; defaultRepositories?: string[] }

/** The stage's choice after a `set`: what it was, with what the request changes. Off drops the default. */
function choiceAfter(before: CheckpointProfile, req: BenchStageSetRequest): StageChoice {
  const cardsChoose = req.cardsChoose ?? before.repositorySelection === "card";
  if (!cardsChoose) {
    if (req.defaultRepositories?.length) refuse(400, "default repositories are for a stage whose cards choose (--cards-choose)");
    return { cardsChoose };
  }
  const defaults = req.defaultRepositories ?? before.defaultRepositories;
  return { cardsChoose, ...(defaults?.length ? { defaultRepositories: [...defaults] } : {}) };
}

function buildProfile(f: {
  name: string; tenantId: string; organizationId: string; sourceTenantId: string; audience: string; reporter: string;
  station: StationFacts; agentKey: string; profileKey: string | null; served: BenchRegistryProfileView;
  repositories: PublicRepository[]; checkpointRepository: string; choice: StageChoice; placement: Placement;
}): CheckpointProfile {
  const t = f.served.target;
  if (t.tenant_id !== f.tenantId || t.station_id !== f.station.id || t.node_id !== f.placement.registryNode)
    return refuse(502, "the node serves this stage under another workspace, station or node; nothing was changed on the hub");
  const digests = new Map(f.served.repositories.map((r) => [r.name, r]));
  const repositories = f.repositories.toSorted((a, b) => (a.name < b.name ? -1 : 1)).map((r) => {
    const served = digests.get(r.name) ?? refuse(502, `the node does not serve repository ${r.name} for this stage`);
    return { name: r.name, repositorySHA256: served.repository_sha256, provider: r.provider, repository: r.repository,
      objectFormat: served.object_format };
  });
  try {
    return parseCheckpointProfile({
      version: "agentpod.checkpoint-profile.v1", organizationId: f.organizationId, sourceTenantId: f.sourceTenantId,
      sourceOrigin: f.audience, sourceAudience: f.audience, reporterPrincipalId: f.reporter,
      ownerPrincipalId: f.station.ownerPrincipalId, occupantPrincipalId: f.station.principalId,
      agentKey: f.agentKey, profileKey: normalizeRosterProfileKey(f.profileKey), coordinatorProfileId: f.name,
      occupancyEpoch: f.station.occupancyEpoch, target: t, repositories, checkpointRepository: f.checkpointRepository,
      ...(f.choice.cardsChoose ? { repositorySelection: "card" } : {}),
      ...(f.choice.cardsChoose && f.choice.defaultRepositories?.length
        ? { defaultRepositories: f.choice.defaultRepositories.toSorted() } : {}),
      ...(f.placement.executor ? { executor: f.placement.executor } : {}),
    });
  } catch (error) {
    if (error instanceof CheckpointRefused)
      return refuse(400, "the stage does not make a valid checkpoint profile (check the repository names, " +
        "the checkpoint repository, that each default repository is one of them and holds the checkpoint " +
        "repository unless it is the only one, and that the station's owner and occupant are plane principals)");
    throw error;
  }
}

/**
 * After a node's registry changed, every other stage it serves has a new target. Re-pin each
 * table row to the node's own reply, and adopt each still-file-based profile on the node.
 */
async function repinNode(tenantId: string, nodeId: string, status: BenchRegistryStatus, except: string): Promise<string[]> {
  const repinned: string[] = [];
  const served = new Map(status.profiles.map((p) => [p.id, p]));
  const rows = (await readStages()).filter((s) => s.profile.target.node_id === nodeId && !(s.row.tenantId === tenantId && s.row.name === except));
  const repin = async (profile: CheckpointProfile, tenant: string, origin: "fleet" | "file") => {
    const name = profile.coordinatorProfileId ?? profile.profileKey;
    const servedProfile = served.get(name);
    if (!servedProfile) return;
    const next = parseCheckpointProfile({ ...profile, target: servedProfile.target });
    await upsertStage({ tenantId: tenant, name, profile: next, origin });
    repinned.push(name);
  };
  for (const s of rows) await repin(s.profile, s.row.tenantId, s.row.origin === "file" ? "file" : "fleet");
  const taken = new Set((await readStages()).map((s) => `${s.row.tenantId}\0${s.row.name}`));
  for (const p of installedFileCheckpointProfiles()) {
    const name = p.coordinatorProfileId ?? p.profileKey;
    if (p.target.node_id !== nodeId || taken.has(`${p.target.tenant_id}\0${name}`) || name === except) continue;
    await repin(p, p.target.tenant_id, "file");
  }
  return repinned;
}

/**
 * On a repin of a node that names principals: every other stage the node serves whose profile does not name its
 * pinned occupant is written once more with only its selector and `principal_id`, so stages added before the node
 * took principals get theirs. Each write is audited under that stage's own tenant and station. Returns the node's
 * last answer, whose digest the caller pins.
 */
async function namePrincipals(userId: string, tenantId: string, nodeId: string,
  status: BenchRegistryStatus, except: string): Promise<BenchRegistryStatus> {
  if (!(await capabilitiesOf(tenantId, nodeId) ?? []).includes(BENCH_REGISTRY_PRINCIPAL)) return status;
  const served = new Map(status.profiles.map((p) => [p.id, p]));
  for (const s of await readStages()) {
    const t = s.profile.target;
    const name = s.profile.coordinatorProfileId ?? s.profile.profileKey;
    if (t.node_id !== nodeId || (s.row.tenantId === tenantId && name === except)) continue;
    const p = served.get(name);
    if (!p || p.principal_id === s.profile.occupantPrincipalId) continue;
    const change: NodeProfileChange = { id: name, tenant_id: t.tenant_id, board_id: t.board_id, agent_id: t.agent_id,
      station_id: t.station_id, principal_id: s.profile.occupantPrincipalId };
    const [own] = await db.select({ stationKey: stations.stationKey, harness: stations.harness }).from(stations)
      .where(tenantScope(stations, s.row.tenantId, eq(stations.id, t.station_id)));
    const station: StationFacts = { id: t.station_id, nodeId, stationKey: own?.stationKey ?? "", principalId: s.profile.occupantPrincipalId,
      ownerPrincipalId: s.profile.ownerPrincipalId, occupancyEpoch: s.profile.occupancyEpoch, harness: own?.harness ?? "" };
    status = expectAnswer(await audited(userId, s.row.tenantId, station, "bench.registry.set",
      { stage: name, boardId: t.board_id, action: "principal" }, () => nodeRegistrySet(nodeId, change, false)));
  }
  return status;
}

// ─── views ───────────────────────────────────────────────────────────────────

const TARGET_FIELDS = ["tenant_id", "board_id", "agent_id", "station_id", "node_id", "host_id", "registry_sha256",
  "coordinator_implementation_sha256", "execution_mode", "bench_protocol", "worker_version", "worker_sha256"] as const;

/** The target fields the node serves differently from the hub's pin; empty when they agree. */
export function targetDifference(served: CheckpointProfile["target"], pinned: CheckpointProfile["target"]): (typeof TARGET_FIELDS)[number][] {
  return TARGET_FIELDS.filter((k) => served[k] !== pinned[k]);
}

/** What a stage's row holds beside its profile; a profile only in the file has the defaults. */
interface RowSettings { keepBench: boolean; allowUnchanged: boolean; taskTimeoutSeconds: number; checksOnly: boolean }
const ROW_FIELDS = ["keepBench", "allowUnchanged", "taskTimeoutSeconds", "checksOnly"] as const;
const ROW_DEFAULTS: RowSettings = { keepBench: false, allowUnchanged: false, taskTimeoutSeconds: BENCH_STAGE_TASK_TIMEOUT_DEFAULT_SECONDS, checksOnly: false };
const rowSettings = (row: RowSettings | undefined): RowSettings => row
  ? { keepBench: row.keepBench, allowUnchanged: row.allowUnchanged, taskTimeoutSeconds: row.taskTimeoutSeconds, checksOnly: row.checksOnly }
  : ROW_DEFAULTS;

function view(profile: CheckpointProfile, origin: BenchStageView["origin"], stageId: string | null,
  node: NodeAnswer | undefined, settings: RowSettings = ROW_DEFAULTS): BenchStageView {
  const name = profile.coordinatorProfileId ?? profile.profileKey;
  let served: BenchStageView["served"] = "unknown";
  let detail: string | undefined;
  if (!node) detail = "not asked";
  else if (!node.ok) detail = node.error;
  else {
    const p = node.status.profiles.find((x) => x.id === name);
    if (!node.status.valid) { served = "missing"; detail = `the node's registry is not served (${node.status.problem ?? "invalid"})`; }
    else if (!p) served = "missing";
    else {
      const differ = targetDifference(p.target, profile.target);
      served = differ.length === 0 ? "served" : "drifted";
      if (differ.length) detail = differ.join(", ");
    }
  }
  return { name, origin, boardId: profile.target.board_id, stationId: profile.target.station_id, nodeId: profile.target.node_id,
    stageId, agentKey: profile.agentKey, agentId: profile.target.agent_id, checkpointRepository: profile.checkpointRepository,
    repositories: profile.repositories.map((r) => ({ name: r.name, provider: r.provider, repository: r.repository,
      repositorySHA256: r.repositorySHA256 })),
    cardsChoose: profile.repositorySelection === "card",
    ...(profile.defaultRepositories ? { defaultRepositories: [...profile.defaultRepositories] } : {}),
    registrySHA256: profile.target.registry_sha256, execution: isRemoteProfile(profile) ? "remote" : "one-shot",
    ...(isRemoteProfile(profile) ? { benchNodeId: profile.target.node_id } : {}), ...settings, served,
    ...(detail ? { detail } : {}) };
}

function nextSteps(profile: CheckpointProfile, stageId: string | null, hasMcpToken: boolean, merged: MergedStagePolicy): string[] {
  const field = merged.field;
  const steps = [
    ...(merged.conflicts.length ? [`The stages registered against this SuperPipeline stage (${merged.stages.join(", ")}) disagree, and one ` +
      `policy holds one value: ${merged.conflicts.join("; ")}. Make them agree with fleet bench stage set before setting the policy.`] : []),
    `SuperPipeline: link the board agent ${profile.target.agent_id} to the agent principal ${profile.occupantPrincipalId} (a person does this in SuperPipeline).`,
    `SuperPipeline: set the stage's ${field} to the ${field} above (PATCH the stage ${stageId ?? "STAGE"} on board ${profile.target.board_id})` +
      (merged.stages.length > 1 ? `; it names the executors of every stage registered against it (${merged.stages.join(", ")})` : "") +
      (field === "cardCheckpointPolicy"
        ? ', with "checkpointPolicy": null in the same PATCH if the stage has one: a stage carries one or the other.'
        : "."),
    "Accounts: the hub's service principal needs the checkpoints:submit and checkpoints:read scopes (once per deployment).",
  ];
  if (!hasMcpToken)
    steps.push(`Give the agent its run-only board tools: fleet bridge set ${profile.agentKey} --mcp-token spa_… (a run-scoped token).`);
  steps.push(`Then: fleet bench doctor ${profile.coordinatorProfileId ?? profile.profileKey}`);
  return steps;
}

const switchedStep = (key: string, stage: string) =>
  `The roster row ${key} now claims every card on its board as its station's occupant (station-plane sign-in). ` +
  "Its claim token is kept until the first claim that way succeeds; until then " +
  `fleet bridge restore-token ${key} (or fleet bench stage rm ${stage} --restore-token) returns it to the token.`;

/**
 * This stage's own pins that a write changed, by field, with the value before and after — and
 * `keepBench`, `allowUnchanged` and `taskTimeoutSeconds`, which live on the hub's row rather than in
 * the pins, when the write changed them, and `execution` when the write switched it.
 */
function pinChanges(before: CheckpointProfile | undefined, after: CheckpointProfile,
  rowBefore: RowSettings, rowAfter: RowSettings): Record<string, { from: string | number | boolean; to: string | number | boolean }> {
  if (!before) return {};
  return Object.fromEntries([
    ...targetDifference(after.target, before.target).map((k) => [k, { from: before.target[k], to: after.target[k] }] as const),
    ...ROW_FIELDS.filter((k) => rowBefore[k] !== rowAfter[k])
      .map((k) => [k, { from: rowBefore[k], to: rowAfter[k] }] as const),
    ...(isRemoteProfile(before) !== isRemoteProfile(after)
      ? [["execution", { from: isRemoteProfile(before) ? "remote" : "one-shot", to: isRemoteProfile(after) ? "remote" : "one-shot" }] as const] : []),
  ]);
}

/** What a write sets beside the profile. Each left out keeps the row's value (a new row: the default, off). */
interface FinishOptions { before?: CheckpointProfile; keepBench?: boolean; allowUnchanged?: boolean; taskTimeoutSeconds?: number;
  checksOnly?: boolean; rosterSwitched?: boolean }

async function finish(userId: string, tenantId: string, name: string, profile: CheckpointProfile, stageId: string | null,
  status: BenchRegistryStatus, created: boolean, rosterKey: string, opts: FinishOptions = {}): Promise<StageResult> {
  const { before, keepBench, taskTimeoutSeconds, checksOnly, rosterSwitched = false } = opts;
  // A checks-only stage settles the writer's checkpoint unchanged: its printed policy allows that.
  const allowUnchanged = checksOnly ? true : opts.allowUnchanged;
  // Read before the write: a stage with no row yet (one adopted from the profile file) has the defaults.
  const rowBefore = (await readStage(tenantId, name))?.row;
  await upsertStage({ tenantId, name, profile, stageId, origin: "fleet", createdBy: userId,
    ...(keepBench === undefined ? {} : { keepBench }), ...(allowUnchanged === undefined ? {} : { allowUnchanged }),
    ...(taskTimeoutSeconds === undefined ? {} : { taskTimeoutSeconds }), ...(checksOnly === undefined ? {} : { checksOnly }) });
  const stored = await readStages(tenantId);
  const rowAfter = stored.find((s) => s.row.name === name)?.row;
  const settings = rowSettings(rowAfter);
  const unchanged = settings.allowUnchanged;
  const repinned = await repinNode(tenantId, profile.target.node_id, status, name);
  await reloadStageProfiles();
  const merged = mergedStagePolicy({ name, profile, allowUnchanged: unchanged, stageId: rowAfter?.stageId ?? stageId }, stored);
  const [row] = await db.select({ mcp: bridgeAgents.mcpTokenEncrypted }).from(bridgeAgents)
    .where(and(eq(bridgeAgents.tenantId, tenantId), eq(bridgeAgents.key, rosterKey)));
  return {
    status: created ? 201 : 200,
    // `changed` is this stage's own pins and its row's settings; `otherStagesRepinned` names the other stages on the node
    // that were moved to its new digest. Named so: a bare `repinned: []` read as "nothing was repinned".
    body: { stage: view(profile, "fleet", stageId, { ok: true, status }, settings),
      changed: pinChanges(before, profile, rowSettings(rowBefore), settings),
      otherStagesRepinned: repinned,
      // Named when `add` switched a token row: it now claims the board's ordinary cards as its station's occupant.
      ...(rosterSwitched ? { rosterSwitched: rosterKey } : {}),
      // One policy for every stage registered against the same SuperPipeline stage (same board and stage id).
      ...printedPolicy(merged), policyStages: merged.stages, ...(merged.conflicts.length ? { policyConflicts: merged.conflicts } : {}),
      nextSteps: [...(rosterSwitched ? [switchedStep(rosterKey, name)] : []), ...nextSteps(profile, stageId, Boolean(row?.mcp), merged)] },
  };
}

async function audited<T extends NodeAnswer>(userId: string, tenantId: string, station: StationFacts, verb: string,
  params: Record<string, unknown>, send: () => Promise<T>): Promise<T> {
  // Before the node is asked, so a write that then fails still leaves its record. No clone
  // identity or argument is in `params`.
  const audit = await recordAudit(db, { tenantId, userId, nodeId: station.nodeId, stationKey: station.stationKey, verb, params });
  const answer = await send();
  await audit.done(answer.ok ? "ok" : "error", answer.ok ? undefined : answer.error).catch(() => {});
  return answer;
}

// ─── the verbs ───────────────────────────────────────────────────────────────

export function addBenchStage(userId: string, tenantId: string, req: BenchStageAddRequest): Promise<StageResult> {
  return guarded(async () => {
    const stages = await readStages(tenantId);
    if (stages.some((s) => s.row.name === req.name)) refuse(409, `stage ${req.name} exists; change it with fleet bench stage set`);
    if (stages.some((s) => s.row.boardId === req.boardId && s.row.stationId === req.stationId))
      refuse(409, "another stage already serves this board on this station");
    const station = await stationFacts(tenantId, req.stationId);
    const placement = await placementFor(tenantId, station, req.execution === "remote" ? req.benchNodeId : undefined);
    if (req.checksOnly) await requireChecksOnlyNode(tenantId, placement.registryNode);
    const organizationId = await organizationOf(tenantId);
    const at = audience();
    const sourceTenantId = sourceTenant(tenantId, req.sourceTenantId, stages);
    const reporterId = await reporter(at);
    const plan = await rosterPlan(tenantId, req.name, req.stationId, req.boardId, req.bridgeKey);
    const change: NodeProfileChange = { id: req.name, tenant_id: tenantId, board_id: req.boardId, agent_id: req.agentId,
      station_id: req.stationId, checkpoint_repository: req.checkpointRepository, repositories: nodeRepositories(req.repositories),
      ...nodeWorker(req.worker, placement), ...await principalChange(tenantId, placement.registryNode, station.principalId) };
    let status = expectAnswer(await audited(userId, tenantId, { ...station, nodeId: placement.registryNode }, "bench.registry.set",
      { stage: req.name, boardId: req.boardId, action: "add" }, () => nodeRegistrySet(placement.registryNode, change, req.repin ?? false)));
    if (req.repin) status = await namePrincipals(userId, tenantId, placement.registryNode, status, req.name);
    const served = status.profiles.find((p) => p.id === req.name) ?? refuse(502, "the node did not serve the stage it was given");
    const profile = buildProfile({ name: req.name, tenantId, organizationId, sourceTenantId, audience: at, reporter: reporterId, station,
      agentKey: plan.key, profileKey: plan.profileKey, served, repositories: req.repositories, checkpointRepository: req.checkpointRepository,
      choice: { cardsChoose: req.cardsChoose === true, ...(req.defaultRepositories ? { defaultRepositories: req.defaultRepositories } : {}) },
      placement });
    // The roster changes only now, once the node serves the stage: a refused node write leaves the row as it was.
    const roster = await applyRoster(userId, tenantId, plan, req.stationId, req.boardId);
    return finish(userId, tenantId, req.name, profile, req.stageId ?? null, status, true, roster.key,
      { keepBench: req.keepBench ?? false, allowUnchanged: req.allowUnchanged ?? false,
        taskTimeoutSeconds: req.taskTimeoutSeconds ?? BENCH_STAGE_TASK_TIMEOUT_DEFAULT_SECONDS, checksOnly: req.checksOnly ?? false,
        rosterSwitched: plan.action === "switch" });
  });
}

/** The stage's current profile: a table row, or a profile still served from the legacy file. */
async function currentStage(tenantId: string, name: string): Promise<{ profile: CheckpointProfile; stageId: string | null }> {
  const stored = await readStage(tenantId, name);
  if (stored) return { profile: stored.profile, stageId: stored.row.stageId };
  const file = installedFileCheckpointProfiles().find((p) => p.target.tenant_id === tenantId && (p.coordinatorProfileId ?? p.profileKey) === name);
  return file ? { profile: file, stageId: null } : refuse(404, `no stage named ${name} in this workspace`);
}

/**
 * A `set`'s bench node: undefined for a stage that is (or becomes) one-shot. Switching execution
 * is the same write as any other; a switch to one-shot gives the worker again, which a remote
 * stage's node never held.
 */
function remoteBenchNode(before: CheckpointProfile, req: BenchStageSetRequest): string | undefined {
  const wasRemote = isRemoteProfile(before);
  const remote = (req.execution ?? (wasRemote ? "remote" : "one-shot")) === "remote";
  if (!remote) {
    if (req.benchNodeId !== undefined) refuse(400, "--bench-node is for a remote stage (--execution remote)");
    if (wasRemote && !req.worker) refuse(400, "a stage that becomes one-shot needs its --worker");
    return undefined;
  }
  if (req.worker) refuse(400, "a remote stage runs no worker on the bench host; drop --worker");
  return req.benchNodeId ?? (wasRemote ? before.target.node_id : undefined) ??
    refuse(400, "a remote stage names its bench node (--bench-node)");
}

export function setBenchStage(userId: string, tenantId: string, name: string, req: BenchStageSetRequest): Promise<StageResult> {
  return guarded(async () => {
    if (Object.keys(req).length === 0) refuse(400, "nothing to change");
    const { profile: before, stageId } = await currentStage(tenantId, name);
    const choice = choiceAfter(before, req);
    const boardId = req.boardId ?? before.target.board_id;
    const stationId = req.stationId ?? before.target.station_id;
    const station = await stationFacts(tenantId, stationId);
    const placement = await placementFor(tenantId, station, remoteBenchNode(before, req));
    const checksOnly = await checksOnlyAfter(tenantId, name, req, placement);
    const moved = placement.registryNode !== before.target.node_id;
    if (moved && placement.executor && !req.repositories)
      refuse(400, "the stage's bench moves to another node: give its --repo list again, which only the old node holds");
    if (moved && !placement.executor && (!req.repositories || !req.worker))
      refuse(400, "the stage moves to a station on another node: give its --repo list and --worker again, which only the old node holds");
    const organizationId = await organizationOf(tenantId);
    const at = audience();
    const reporterId = await reporter(at);
    const others = (await readStages(tenantId)).filter((s) => s.row.name !== name);
    if (others.some((s) => s.row.boardId === boardId && s.row.stationId === stationId))
      refuse(409, "another stage already serves this board on this station");
    // The roster row follows the stage: same board, same station.
    if (boardId !== before.target.board_id || stationId !== before.target.station_id) {
      try {
        const done = await updateBridgeAgent(tenantId, before.agentKey, { boardId, stationId });
        if (!done) refuse(409, `the stage's roster row ${before.agentKey} is gone; add it again with fleet bridge add`);
      } catch (error) {
        if (error instanceof StageRefusal) throw error;
        refuse(400, `the stage's roster row: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const [roster] = await db.select().from(bridgeAgents)
      .where(and(eq(bridgeAgents.tenantId, tenantId), eq(bridgeAgents.key, before.agentKey)));
    if (!roster) return refuse(409, `the stage's roster row ${before.agentKey} is gone; add it again with fleet bridge add`);
    const change: NodeProfileChange = { id: name, tenant_id: tenantId, board_id: boardId, agent_id: req.agentId ?? before.target.agent_id,
      station_id: stationId, ...(req.checkpointRepository ? { checkpoint_repository: req.checkpointRepository } : {}),
      ...(req.repositories ? { repositories: nodeRepositories(req.repositories) } : {}), ...nodeWorker(req.worker, placement),
      ...await principalChange(tenantId, placement.registryNode, station.principalId) };
    let status = expectAnswer(await audited(userId, tenantId, { ...station, nodeId: placement.registryNode }, "bench.registry.set",
      { stage: name, boardId, action: "set" }, () => nodeRegistrySet(placement.registryNode, change, req.repin ?? false)));
    if (req.repin) status = await namePrincipals(userId, tenantId, placement.registryNode, status, name);
    if (moved) {
      // The new node serves it; the old one stops. A failure here leaves a profile the hub no
      // longer pins, which `stage list` on that node shows and nothing selects.
      const old = await nodeRegistryRemove(before.target.node_id, name);
      if (old.ok) await repinNode(tenantId, before.target.node_id, old.status, name);
    }
    const served = status.profiles.find((p) => p.id === name) ?? refuse(502, "the node did not serve the stage it was given");
    const profile = buildProfile({ name, tenantId, organizationId, sourceTenantId: req.sourceTenantId ?? before.sourceTenantId,
      audience: at, reporter: reporterId, station, agentKey: roster.key, profileKey: roster.profileKey, served,
      repositories: req.repositories ?? before.repositories, checkpointRepository: req.checkpointRepository ?? before.checkpointRepository,
      choice, placement });
    return finish(userId, tenantId, name, profile, req.stageId ?? stageId, status, false, roster.key,
      { before, keepBench: req.keepBench, allowUnchanged: req.allowUnchanged, taskTimeoutSeconds: req.taskTimeoutSeconds, checksOnly });
  });
}

/**
 * A `set`'s checks-only setting: the request's, else the row's. Only a remote stage checks only, so a
 * stage that becomes one-shot stops; one that checks needs its bench node to make the copy, and cannot
 * also refuse unchanged.
 */
async function checksOnlyAfter(tenantId: string, name: string, req: BenchStageSetRequest, placement: Placement): Promise<boolean> {
  const before = (await readStage(tenantId, name))?.row.checksOnly ?? false;
  if (!placement.executor) {
    if (req.checksOnly) refuse(400, "--checks-only is for a remote stage (--execution remote)");
    return false;
  }
  const after = req.checksOnly ?? before;
  if (after && req.allowUnchanged === false)
    refuse(400, "a checks-only stage settles the writer's checkpoint unchanged: it cannot also refuse unchanged (--allow-unchanged=false)");
  // Asked on every write that keeps it on: the stage may have moved to another bench node.
  if (after) await requireChecksOnlyNode(tenantId, placement.registryNode);
  return after;
}

/** Why `rm --restore-token` cannot restore, refused before anything is removed. */
const RESTORE_REFUSAL: Record<RestoreTokenRefusal, string> = {
  missing: "is gone",
  no_source: "already claims with a token",
  none_kept: "keeps no previous claim token (its first claim on station-plane sign-in succeeded, or it never had one)",
};

export function removeBenchStage(userId: string, tenantId: string, name: string, opts: { restoreToken?: boolean } = {}): Promise<StageResult> {
  return guarded(async () => {
    const { profile } = await currentStage(tenantId, name);
    const [kept] = await db.select({ source: bridgeAgents.credentialSource, previous: bridgeAgents.previousTokenEncrypted })
      .from(bridgeAgents).where(and(eq(bridgeAgents.tenantId, tenantId), eq(bridgeAgents.key, profile.agentKey)));
    if (opts.restoreToken) {
      const why: RestoreTokenRefusal | undefined = !kept ? "missing" : !kept.source ? "no_source" : !kept.previous ? "none_kept" : undefined;
      if (why) refuse(409, `the roster row ${profile.agentKey} ${RESTORE_REFUSAL[why]}; nothing was removed`, "NO_TOKEN_TO_RESTORE");
    }
    const [s] = await db.select().from(stations).where(tenantScope(stations, tenantId, eq(stations.id, profile.target.station_id)));
    const station: StationFacts = { id: profile.target.station_id, nodeId: profile.target.node_id, stationKey: s?.stationKey ?? "",
      principalId: profile.occupantPrincipalId, ownerPrincipalId: profile.ownerPrincipalId, occupancyEpoch: profile.occupancyEpoch,
      harness: s?.harness ?? "" };
    const answer = await audited(userId, tenantId, station, "bench.registry.remove", { stage: name },
      () => nodeRegistryRemove(profile.target.node_id, name));
    // A node that no longer has the profile has nothing to remove; any other refusal keeps the row.
    if (!answer.ok && !answer.error.startsWith("not_found")) expectAnswer(answer);
    await deleteStage(tenantId, name);
    const repinned = answer.ok ? await repinNode(tenantId, profile.target.node_id, answer.status, name) : [];
    await reloadStageProfiles();
    const fileStillDeclares = installedFileCheckpointProfiles()
      .some((p) => p.target.tenant_id === tenantId && (p.coordinatorProfileId ?? p.profileKey) === name);
    const restored = opts.restoreToken ? (await restorePreviousToken(tenantId, profile.agentKey)).ok : false;
    const key = profile.agentKey;
    return { status: 200, body: { removed: name, otherStagesRepinned: repinned, fileStillDeclares,
      ...(opts.restoreToken ? { tokenRestored: restored } : {}),
      nextSteps: [
        restored ? `The roster row ${key} claims with its previous token again.`
          : `The roster row ${key} is kept; remove it with fleet bridge rm ${key} if the agent should stop claiming.`,
        ...(opts.restoreToken && !restored ? [`The roster row ${key}'s previous token was forgotten in the meantime (its first claim on station-plane sign-in succeeded); it keeps that sign-in.`] : []),
        ...(!opts.restoreToken && kept?.source && kept.previous
          ? [`The roster row ${key} still keeps the claim token it had before the stage switched it; fleet bridge restore-token ${key} returns it to that token.`] : []),
        ...(fileStillDeclares ? ["The legacy profile file still declares this stage; remove it there too, or it is served from the file again after its node registry matches."] : [])] } };
  });
}

export async function listBenchStages(tenantId: string): Promise<{ stages: BenchStageView[] }> {
  const stages = await readStages(tenantId);
  const names = new Set(stages.map((s) => s.row.name));
  const fileOnly = installedFileCheckpointProfiles().filter((p) => p.target.tenant_id === tenantId &&
    !names.has(p.coordinatorProfileId ?? p.profileKey) &&
    !stages.some((s) => s.row.boardId === p.target.board_id && s.row.stationId === p.target.station_id));
  const nodeIds = new Set([...stages.map((s) => s.profile.target.node_id), ...fileOnly.map((p) => p.target.node_id)]);
  const answers = new Map<string, NodeAnswer>();
  await Promise.all([...nodeIds].map(async (id) => answers.set(id, await nodeRegistryStatus(id))));
  const out = [
    ...stages.map((s) => view(s.profile, s.row.origin === "file" ? "file" : "fleet", s.row.stageId, answers.get(s.profile.target.node_id),
      rowSettings(s.row))),
    ...fileOnly.map((p) => view(p, "file-only", null, answers.get(p.target.node_id))),
  ];
  out.sort((a, b) => a.name.localeCompare(b.name));
  return { stages: out };
}

/** For the doctor: the stage's pinned profile, from the table or the file, its task timeout and its one merged policy. */
export async function stageProfile(tenantId: string, name: string): Promise<{ profile: CheckpointProfile; origin: string;
  stageId: string | null; taskTimeoutSeconds: number; checksOnly: boolean; policy: MergedStagePolicy } | undefined> {
  const stages = await readStages(tenantId);
  const stored = stages.find((s) => s.row.name === name);
  if (stored) return { profile: stored.profile, origin: stored.row.origin, stageId: stored.row.stageId,
    taskTimeoutSeconds: stored.row.taskTimeoutSeconds, checksOnly: stored.row.checksOnly, policy: mergedStagePolicy({ name, profile: stored.profile, allowUnchanged: stored.row.allowUnchanged, stageId: stored.row.stageId }, stages) };
  const file = installedFileCheckpointProfiles().find((p) => p.target.tenant_id === tenantId && (p.coordinatorProfileId ?? p.profileKey) === name);
  return file ? { profile: file, origin: "file-only", stageId: null, taskTimeoutSeconds: BENCH_STAGE_TASK_TIMEOUT_DEFAULT_SECONDS, checksOnly: false,
    policy: mergedStagePolicy({ name, profile: file, allowUnchanged: false, stageId: null }, stages) } : undefined;
}
