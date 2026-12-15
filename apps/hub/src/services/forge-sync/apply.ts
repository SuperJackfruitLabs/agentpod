/**
 * Applies a `SyncPlan` to the forge, in a fixed order: create the `card/**` and
 * `superbench/checkpoints/**` protections; then create or update the derived teams, add members, add
 * repos; then remove repos, remove members; then the legacy-team actions. Protection comes first so no
 * agent holds write on a repo whose card or checkpoint branches the forge would still let it
 * force-push or delete; granting precedes revoking so a run that stops
 * half way has never narrowed access before widening it. It stops at the first failed call,
 * reporting what was applied and what failed.
 *
 * Each change is reported to `onChange` once it has run (ok or error) so the caller can audit it.
 * Messages carry a change label and an HTTP status, never a body or a credential.
 */
import { forgeCall, type FetchLike, type ForgeConfig } from "../forge";
import type { SyncPlan } from "./plan";

/** The units a derived team gets: code, issues, pull requests and the rest a developer team has. */
const TEAM_UNITS = [
  "repo.code",
  "repo.issues",
  "repo.pulls",
  "repo.releases",
  "repo.wiki",
  "repo.ext_wiki",
  "repo.ext_issues",
  "repo.projects",
  "repo.packages",
  "repo.actions",
];

const enc = encodeURIComponent;
const lc = (s: string): string => s.toLowerCase();
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object";

const ok = (s: number): boolean => s >= 200 && s < 300;

export class ForgeSyncApplyError extends Error {
  constructor(
    readonly applied: string[],
    readonly failed: string,
    readonly status: number,
  ) {
    super(`forge sync stopped at "${failed}" (HTTP ${status}).`);
  }
}

export interface ApplyOptions {
  org: string;
  fetchImpl?: FetchLike;
  onChange?: (change: string, outcome: "ok" | "error") => Promise<void> | void;
}

type Step = { label: string; run: () => Promise<{ status: number }> };

export async function applyForgeSync(
  cfg: ForgeConfig,
  plan: SyncPlan,
  o: ApplyOptions,
): Promise<{ applied: string[] }> {
  const f = o.fetchImpl ?? fetch;
  let ids: Map<string, number> | null = null;

  async function loadIds(): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (let page = 1; page <= 200; page++) {
      const res = await forgeCall(cfg, "GET", `/orgs/${enc(o.org)}/teams?page=${page}&limit=50`, f);
      if (res.status !== 200 || !Array.isArray(res.body)) throw new ForgeSyncApplyError([], "list teams", res.status);
      if (res.body.length === 0) return out;
      for (const row of res.body) {
        const t: unknown = row;
        if (isObject(t) && typeof t.id === "number" && typeof t.name === "string") out.set(lc(t.name), t.id);
      }
    }
    return out;
  }
  const idOf = async (team: string): Promise<number | null> => {
    ids ??= await loadIds();
    return ids.get(lc(team)) ?? null;
  };
  const withTeam = (team: string, then: (id: number) => Promise<{ status: number }>) => async (): Promise<{ status: number }> => {
    const id = await idOf(team);
    return id === null ? { status: 404 } : then(id);
  };
  const call = (method: string, path: string, body?: unknown) => async () => {
    const r = await forgeCall(cfg, method, path, f, body);
    return { status: r.status };
  };

  const protect: Step[] = plan.protections.map((p) => ({
    label: `protect ${p.rule} on ${p.repo}`,
    // Push stays open to everyone with write (no allowlist): the rule is there for what a protected
    // branch refuses by default, a force-push and a deletion.
    run: call("POST", `/repos/${p.repo.split("/").map(enc).join("/")}/branch_protections`, {
      rule_name: p.rule,
      enable_push: true,
      enable_push_whitelist: false,
    }),
  }));
  const grant: Step[] = [];
  const revoke: Step[] = [];
  const legacy: Step[] = [];

  for (const t of plan.teams) {
    if (t.create) {
      grant.push({
        label: `create team ${t.name} (${t.permission})`,
        run: async () => {
          const r = await forgeCall(cfg, "POST", `/orgs/${enc(o.org)}/teams`, f, {
            name: t.name,
            description: "Derived from the organization plane's access grants; do not edit by hand.",
            permission: t.permission,
            includes_all_repositories: false,
            can_create_org_repo: false,
            units: TEAM_UNITS,
          });
          ids = null; // the new team's id is read afresh
          return { status: r.status };
        },
      });
    } else if (t.setPermission || t.setIncludesAll === false) {
      grant.push({
        label: `update team ${t.name}${t.setPermission ? ` permission ${t.setPermission}` : ""}${t.setIncludesAll === false ? " includes-all off" : ""}`,
        run: withTeam(t.name, (id) =>
          forgeCall(cfg, "PATCH", `/teams/${id}`, f, {
            name: t.name,
            permission: t.setPermission ?? t.permission,
            includes_all_repositories: false,
            units: TEAM_UNITS,
          }),
        ),
      });
    }
  }
  for (const t of plan.teams) {
    for (const m of t.addMembers) grant.push({ label: `add member ${m} to ${t.name}`, run: withTeam(t.name, (id) => call("PUT", `/teams/${id}/members/${enc(m)}`)()) });
    for (const r of t.addRepos) grant.push({ label: `add repo ${r} to ${t.name}`, run: withTeam(t.name, (id) => call("PUT", `/teams/${id}/repos/${r.split("/").map(enc).join("/")}`)()) });
    for (const r of t.removeRepos) revoke.push({ label: `remove repo ${r} from ${t.name}`, run: withTeam(t.name, (id) => call("DELETE", `/teams/${id}/repos/${r.split("/").map(enc).join("/")}`)()) });
  }
  for (const t of plan.teams) {
    for (const m of t.removeMembers) revoke.push({ label: `remove member ${m} from ${t.name}`, run: withTeam(t.name, (id) => call("DELETE", `/teams/${id}/members/${enc(m)}`)()) });
  }
  for (const l of plan.legacy) {
    if (l.action === "delete") {
      legacy.push({ label: `delete team ${l.team}`, run: withTeam(l.team, (id) => call("DELETE", `/teams/${id}`)()) });
    } else {
      for (const m of l.agentMembers) legacy.push({ label: `remove agent ${m} from ${l.team}`, run: withTeam(l.team, (id) => call("DELETE", `/teams/${id}/members/${enc(m)}`)()) });
    }
  }

  const applied: string[] = [];
  for (const step of [...protect, ...grant, ...revoke, ...legacy]) {
    let status: number;
    try {
      status = (await step.run()).status;
    } catch (e) {
      if (e instanceof ForgeSyncApplyError) status = e.status;
      else status = 0; // the forge was unreachable
    }
    if (!ok(status)) {
      await o.onChange?.(step.label, "error");
      throw new ForgeSyncApplyError(applied, step.label, status);
    }
    applied.push(step.label);
    await o.onChange?.(step.label, "ok");
  }
  return { applied };
}
