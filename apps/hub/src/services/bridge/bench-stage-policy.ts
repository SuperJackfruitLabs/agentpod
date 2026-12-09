/**
 * The SuperPipeline stage policy a bench stage needs, printed by `fleet bench stage add|set` and
 * the doctor, and compared by the doctor with what the board holds. No service route writes it
 * yet: a person applies it on the board.
 *
 * A bench stage is one station serving one board, so a board stage staffed by several agents is
 * several bench stages. They share one policy on the board: one `executors` list naming every
 * agent and station, and one set of everything else. `mergedStagePolicy` builds that policy from
 * every stage registered against the same SuperPipeline stage (same board, same `--stage-id`), and
 * names each field on which they disagree, since one policy cannot hold two values.
 */
import type { CheckpointProfile } from "./checkpoint-profile";
import { boardReadCredential } from "./roster";
import { SuperpipelineApiError, SuperpipelineClient, fetchAdapter } from "./superpipeline";
import type { StoredStage } from "./bench-stage-store";

/**
 * One stage's own policy: its `checkpointPolicy` (v1), or for a stage whose cards choose its
 * `cardCheckpointPolicy` (v2), whose `repositories` is the allow-list.
 */
export function checkpointPolicyFor(profile: CheckpointProfile, allowUnchanged = false) {
  const common = {
    kind: "superbench", allowUnchanged,
    repositories: profile.repositories.map((r) => ({ name: r.name, provider: r.provider, repository: r.repository })),
    checkpointRepository: profile.checkpointRepository, reporterPrincipalId: profile.reporterPrincipalId,
    nodeId: profile.target.node_id, executors: [{ agentId: profile.target.agent_id, stationId: profile.target.station_id }],
  };
  if (profile.repositorySelection !== "card") return { version: "superpipeline.checkpoint-policy.v1", ...common };
  return { version: "superpipeline.checkpoint-policy.v2", repositorySelection: "card", ...common,
    ...(profile.defaultRepositories ? { defaultRepositories: [...profile.defaultRepositories] } : {}) };
}
export type StageCheckpointPolicy = ReturnType<typeof checkpointPolicyFor>;

/**
 * The SuperPipeline stage field the printed policy belongs in, and the key it is printed under: a
 * person copies the key with the value, so a v2 policy printed as `checkpointPolicy` was pasted
 * into the field SuperPipeline refuses it in.
 */
export const policyField = (profile: CheckpointProfile): "cardCheckpointPolicy" | "checkpointPolicy" =>
  profile.repositorySelection === "card" ? "cardCheckpointPolicy" : "checkpointPolicy";

/** One registered stage, as the merge reads it. */
export interface PolicyMember { name: string; profile: CheckpointProfile; allowUnchanged: boolean; stageId: string | null }

export interface MergedStagePolicy {
  field: "cardCheckpointPolicy" | "checkpointPolicy";
  policy: StageCheckpointPolicy;
  /** Every stage the policy covers, this one included, by name. */
  stages: string[];
  /** One sentence per field the stages disagree on, naming each stage's value. Empty when they agree. */
  conflicts: string[];
}

/** JSON with sorted keys, so two equal values print the same. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

type Executor = { agentId: string; stationId: string };
const executorKey = (e: Executor) => `${e.agentId}/${e.stationId}`;
/** An executor as the board stores it, by the same key; anything else by its JSON. */
const storedExecutorKey = (x: unknown): string =>
  x !== null && typeof x === "object" && "agentId" in x && "stationId" in x ? `${String(x.agentId)}/${String(x.stationId)}` : stableJson(x);
const shown = (value: unknown) => (value === undefined ? "none" : stableJson(value));

/**
 * The one policy for `self` and every other stored stage registered against the same SuperPipeline
 * stage: same board and the same `--stage-id`. A stage with no stage id stands alone. Everything but
 * `executors` comes from `self`; `executors` is every member's, sorted. Each other field on which
 * the members disagree is a conflict, so the printed policy is right for `self` and wrong for some
 * other member until they agree.
 */
export function mergedStagePolicy(self: PolicyMember, stored: readonly StoredStage[]): MergedStagePolicy {
  const others: PolicyMember[] = self.stageId === null ? [] : stored
    .filter((s) => s.row.name !== self.name && s.row.boardId === self.profile.target.board_id && s.row.stageId === self.stageId)
    .map((s) => ({ name: s.row.name, profile: s.profile, allowUnchanged: s.row.allowUnchanged, stageId: s.row.stageId }));
  const members = [self, ...others].toSorted((a, b) => a.name.localeCompare(b.name));
  const own = checkpointPolicyFor(self.profile, self.allowUnchanged);
  const each = members.map((m) => {
    const policy = checkpointPolicyFor(m.profile, m.allowUnchanged);
    return { name: m.name, executors: policy.executors, fields: new Map<string, unknown>(Object.entries(policy)) };
  });
  const conflicts: string[] = [];
  const keys = new Set(each.flatMap((e) => [...e.fields.keys()]).filter((k) => k !== "executors"));
  for (const key of [...keys].toSorted()) {
    if (new Set(each.map((e) => stableJson(e.fields.get(key)))).size > 1)
      conflicts.push(`${key}: ${each.map((e) => `${e.name} has ${shown(e.fields.get(key))}`).join(", ")}`);
  }
  const executors = new Map<string, Executor>();
  for (const e of each) for (const x of e.executors) executors.set(executorKey(x), x);
  return { field: policyField(self.profile), policy: { ...own, executors: [...executors.values()].toSorted((a, b) =>
    executorKey(a).localeCompare(executorKey(b))) }, stages: members.map((m) => m.name), conflicts };
}

/** `{ checkpointPolicy: … }` or `{ cardCheckpointPolicy: … }`: the policy under its stage field's name. */
export function printedPolicy(merged: Pick<MergedStagePolicy, "field" | "policy">) {
  return merged.field === "cardCheckpointPolicy" ? { cardCheckpointPolicy: merged.policy } : { checkpointPolicy: merged.policy };
}

/**
 * How the board's stored stage differs from the merged policy, one sentence per difference, empty
 * when it holds exactly that policy in the right field. `executors` is compared as a set.
 */
export function boardPolicyDifference(merged: Pick<MergedStagePolicy, "field" | "policy">, stage: Record<string, unknown>): string[] {
  const out: string[] = [];
  const other = merged.field === "cardCheckpointPolicy" ? "checkpointPolicy" : "cardCheckpointPolicy";
  if (stage[other] !== undefined && stage[other] !== null) out.push(`the stage also has a ${other}, which it must not`);
  const stored = stage[merged.field];
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) {
    out.push(`the stage has no ${merged.field}`);
    return out;
  }
  const want = new Map<string, unknown>(Object.entries(merged.policy));
  const have = new Map<string, unknown>(Object.entries(stored));
  for (const key of [...new Set([...want.keys(), ...have.keys()])].toSorted()) {
    if (key === "executors") {
      const list = (v: unknown) => (Array.isArray(v) ? v : []).map((x: unknown) => storedExecutorKey(x));
      const wanted = new Set(list(want.get(key))), held = new Set(list(have.get(key)));
      const missing = [...wanted].filter((x) => !held.has(x)), extra = [...held].filter((x) => !wanted.has(x));
      if (missing.length || extra.length)
        out.push(`executors: ${[missing.length ? `the board lacks ${missing.join(", ")}` : "", extra.length ? `the board also names ${extra.join(", ")}` : ""]
          .filter(Boolean).join("; ")}`);
      continue;
    }
    if (stableJson(want.get(key)) !== stableJson(have.get(key)))
      out.push(`${key}: the board has ${shown(have.get(key))}, the hub expects ${shown(want.get(key))}`);
  }
  return out;
}

export type BoardStageRead =
  | { ok: true; stage: Record<string, unknown> | undefined }
  | { ok: false; error: string; status?: number };

/**
 * The board's stored stage `stageId`, read with the stage's own roster row's credential (its token,
 * or the occupant's exchanged grant), read-only. A row whose token will not decrypt, or whose grant will not exchange, is "could not be read". A board
 * read needs the SuperPipeline `read` scope, which an agent's grant may not hold; that refusal is
 * returned, not thrown.
 */
export async function readBoardStage(tenantId: string, profile: CheckpointProfile, stageId: string): Promise<BoardStageRead> {
  try {
    const credential = await boardReadCredential(tenantId, profile.agentKey);
    if (!credential) return { ok: false, error: `the stage's roster row ${profile.agentKey} is gone, so the hub has no credential to read the board with` };
    const client = new SuperpipelineClient({ baseUrl: profile.sourceOrigin, boardId: profile.target.board_id,
      ...("token" in credential ? { token: credential.token } : { token: "", credential: credential.credential }), fetch: fetchAdapter });
    const stages = await client.boardStages();
    const stage = stages.find((s) => s.key === stageId);
    return { ok: true, stage };
  } catch (error) {
    if (error instanceof SuperpipelineApiError) return { ok: false, status: error.status, error: `the board answered ${error.status}${error.code ? ` ${error.code}` : ""}` };
    return { ok: false, error: "the board could not be read" };
  }
}
