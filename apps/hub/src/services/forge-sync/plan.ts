/**
 * The forge's coarse fence, planned from what the organization plane grants (pure, no I/O).
 *
 * Two derived teams carry it: `agents` (write on every repo some principal may propose on) and
 * `agents-read` (read on every repo some principal may read). A third, `agents-closed` (read on
 * every repo carrying the closed topic), has the shared identity as its only member: the agents'
 * teams leave closed repos out, but the broker that refuses them builds its closed list from what
 * the shared credential can see, so that credential must still see every closed repo. No agent is
 * ever a member of it. The shared identity is a member of each derived team while that team has
 * repos. Given the grants and the forge's current state, `planForgeSync` says what to change; it
 * never touches `Owners`, a protected account or a team with no agent in it, and a state that
 * already matches yields an empty plan.
 *
 * Every repo in `agents` (the repos some principal may propose on) also carries two branch protection
 * rules named exactly `card/**` and `superbench/checkpoints/**`, so the forge itself refuses a
 * force-push or a deletion of a shared card branch or of a SuperBench checkpoint branch: the broker
 * that forwards an agent's push cannot tell a force-push apart. The plan lists each rule a repo
 * lacks; it never removes or edits a protection, and leaves any other rule, and every repo outside
 * `agents`, alone.
 *
 * Matching follows the plane contract: `owner/repo` matches exactly (case-insensitive) even when
 * the repo is closed; `owner/*` matches every repo of that owner except a closed one. Verbs nest
 * (propose includes comment includes read); publish and admin include nothing. A grant that has
 * expired, or is for another system, does not count, and only active principals count.
 */
import type { AccessVerb, PrincipalAccess, AccessGrants } from "../../auth/org-plane/access-grants";

/** The branch protection rule for card branches every repo in `agents` carries. */
export const CARD_RULE = "card/**";
/** The branch protection rule for SuperBench's checkpoint branches every repo in `agents` carries. */
export const CHECKPOINT_RULE = "superbench/checkpoints/**";
/** Every rule a repo in `agents` carries, in the order the plan lists them. */
const AGENT_RULES = [CARD_RULE, CHECKPOINT_RULE] as const;

/** A repository of the organization: `owner/name` as the forge reports it; closed = topic `agents-closed` exactly. */
export type ForgeRepo = { name: string; closed: boolean };

export type ForgeState = {
  org: string;
  /** Each repo with the names of its branch protection rules. */
  repos: (ForgeRepo & { protections: string[] })[];
  teams: {
    id: number;
    name: string;
    permission: "read" | "write" | "owner";
    includesAll: boolean;
    members: string[];
    repos: string[];
  }[];
  /** Actions secret names only. */
  secrets: { repo: string; names: string[] }[];
};

export type SyncPlan = {
  teams: {
    name: DerivedTeam;
    permission: "write" | "read";
    create: boolean;
    addMembers: string[];
    removeMembers: string[];
    addRepos: string[];
    removeRepos: string[];
    setIncludesAll?: false;
    /** The team exists with another permission: set it back. */
    setPermission?: "write" | "read";
  }[];
  /** Teams outside the derived pair holding agents; `permission` and `repos` say what they lose. */
  legacy: {
    team: string;
    permission: "read" | "write" | "owner";
    repos: string[];
    agentMembers: string[];
    otherMembers: string[];
    action: "delete" | "remove-agent-members";
  }[];
  secretsReadableByPRs: { repo: string; names: string[] }[];
  /** Active principals with forge grants but no forge account. */
  unmapped: string[];
  /**
   * Protected accounts found inside a derived team. The planner never moves them, but changing the
   * team's repos changes what they can reach, so the applier must refuse while this is non-empty.
   */
  conflicts: { team: string; account: string; reason: "protected-account-in-derived-team" }[];
  /** Each rule (`card/**`, `superbench/checkpoints/**`) a repo in `agents` lacks: the rule to create on it. */
  protections: { repo: string; rule: typeof CARD_RULE | typeof CHECKPOINT_RULE }[];
};

export type DerivedTeam = "agents" | "agents-read" | "agents-closed";
const DERIVED_TEAMS: DerivedTeam[] = ["agents", "agents-read", "agents-closed"];

const READ_VERBS: AccessVerb[] = ["read", "comment", "propose"];
const lc = (s: string): string => s.toLowerCase();
const byLower = (a: string, b: string): number => (lc(a) < lc(b) ? -1 : lc(a) > lc(b) ? 1 : a < b ? -1 : a > b ? 1 : 0);
const sorted = (xs: Iterable<string>): string[] => [...new Set(xs)].toSorted(byLower);

const counts = (g: PrincipalAccess["grants"][number], system: string, now: Date): boolean =>
  g.system === system && (g.expiresAt === null || Date.parse(g.expiresAt) > now.getTime());

/** The repos (`owner/name`, lowercased, sorted) the principal may read and may propose on. */
export function expandForgeAccess(
  p: PrincipalAccess,
  repos: ForgeRepo[],
  system: "forge",
  now: Date,
): { read: string[]; propose: string[] } {
  if (p.status !== "active") return { read: [], propose: [] };
  const read = new Set<string>();
  const propose = new Set<string>();
  for (const g of p.grants) {
    if (!counts(g, system, now)) continue;
    const mayRead = g.verbs.some((v) => READ_VERBS.includes(v));
    const mayPropose = g.verbs.includes("propose");
    if (!mayRead) continue;
    const resource = lc(g.resource);
    const wildcard = resource.endsWith("/*") ? resource.slice(0, -1) : null;
    for (const r of repos) {
      const name = lc(r.name);
      const hit = wildcard ? !r.closed && name.startsWith(wildcard) : name === resource;
      if (!hit) continue;
      read.add(name);
      if (mayPropose) propose.add(name);
    }
  }
  return { read: sorted(read), propose: sorted(propose) };
}

type Team = ForgeState["teams"][number];

/** The difference between a derived team's wanted shape and what exists (nothing, if no team). */
function teamPlan(
  name: DerivedTeam,
  permission: "write" | "read",
  wantMembers: string[],
  wantRepos: string[],
  existing: Team | undefined,
  protectedSet: Set<string>,
  repoSpelling: Map<string, string>,
): SyncPlan["teams"][number] | null {
  const spell = (r: string): string => repoSpelling.get(lc(r)) ?? r;
  const haveMembers = new Map((existing?.members ?? []).map((m) => [lc(m), m]));
  const haveRepos = new Map((existing?.repos ?? []).map((r) => [lc(r), r]));
  const wantM = new Map(wantMembers.filter((m) => !protectedSet.has(lc(m))).map((m) => [lc(m), m]));
  const wantR = new Set(wantRepos.map(lc));
  const entry: SyncPlan["teams"][number] = {
    name,
    permission,
    create: existing === undefined,
    addMembers: sorted([...wantM].filter(([k]) => !haveMembers.has(k)).map(([, m]) => m)),
    removeMembers: sorted([...haveMembers].filter(([k]) => !wantM.has(k) && !protectedSet.has(k)).map(([, m]) => m)),
    addRepos: sorted([...wantR].filter((k) => !haveRepos.has(k)).map(spell)),
    removeRepos: sorted([...haveRepos].filter(([k]) => !wantR.has(k)).map(([, r]) => r)),
  };
  if (existing?.includesAll) entry.setIncludesAll = false;
  if (existing && existing.permission !== permission) entry.setPermission = permission;
  const empty =
    !entry.create &&
    !entry.addMembers.length &&
    !entry.removeMembers.length &&
    !entry.addRepos.length &&
    !entry.removeRepos.length &&
    entry.setIncludesAll === undefined &&
    entry.setPermission === undefined;
  return empty ? null : entry;
}

export function planForgeSync(
  grants: AccessGrants,
  state: ForgeState,
  opts: { system: "forge"; sharedIdentity: string; protectedAccounts: string[]; now: Date },
): SyncPlan {
  const protectedSet = new Set(opts.protectedAccounts.map(lc));
  const active = grants.principals.filter((p) => p.status === "active");

  const readRepos = new Set<string>();
  const proposeRepos = new Set<string>();
  const readMembers: string[] = [];
  const proposeMembers: string[] = [];
  const unmapped: string[] = [];
  // Every principal the grants document lists counts as an agent, whatever its status, so a
  // suspended one is still taken out of legacy teams. A principal absent from the document
  // entirely cannot be recognised.
  const agentAccounts = new Set(grants.principals.flatMap((p) => (p.accounts.forge ? [lc(p.accounts.forge)] : [])));
  for (const p of active) {
    const account = p.accounts.forge;
    const x = expandForgeAccess(p, state.repos, opts.system, opts.now);
    const anyGrant = p.grants.some((g) => counts(g, opts.system, opts.now));
    if (!account) {
      if (anyGrant) unmapped.push(p.principal);
      continue;
    }
    x.read.forEach((r) => readRepos.add(r));
    x.propose.forEach((r) => proposeRepos.add(r));
    if (x.read.length) readMembers.push(account);
    if (x.propose.length) proposeMembers.push(account);
  }

  const repoSpelling = new Map(state.repos.map((r) => [lc(r.name), r.name]));
  const find = (name: string): Team | undefined => state.teams.find((t) => lc(t.name) === name);
  // The shared identity reaches every repo of a team that has any, for write and for read alike.
  const withShared = (members: string[], repos: Set<string>): string[] => (repos.size ? [...members, opts.sharedIdentity] : members);

  // The closed team follows the forge alone: every closed repo, for the shared identity only. With no
  // closed repo it is not created, and an existing one is emptied.
  const closedRepos = new Set(state.repos.filter((r) => r.closed).map((r) => lc(r.name)));
  const closedTeam = find("agents-closed");
  const teams = [
    teamPlan("agents", "write", withShared(proposeMembers, proposeRepos), [...proposeRepos], find("agents"), protectedSet, repoSpelling),
    teamPlan("agents-read", "read", withShared(readMembers, readRepos), [...readRepos], find("agents-read"), protectedSet, repoSpelling),
    closedRepos.size || closedTeam
      ? teamPlan("agents-closed", "read", withShared([], closedRepos), [...closedRepos], closedTeam, protectedSet, repoSpelling)
      : null,
  ].filter((t): t is SyncPlan["teams"][number] => t !== null);

  const isAgent = (m: string): boolean => !protectedSet.has(lc(m)) && (agentAccounts.has(lc(m)) || lc(m) === lc(opts.sharedIdentity));
  const legacy: SyncPlan["legacy"] = [];
  for (const t of state.teams.toSorted((a, b) => byLower(a.name, b.name))) {
    if (lc(t.name) === "owners" || DERIVED_TEAMS.some((d) => d === lc(t.name))) continue;
    const agentMembers = sorted(t.members.filter(isAgent));
    const otherMembers = sorted(t.members.filter((m) => !isAgent(m)));
    // A team with no agent in it is not ours to touch, empty or not.
    if (agentMembers.length === 0) continue;
    const entry = { team: t.name, permission: t.permission, repos: sorted(t.repos), agentMembers, otherMembers };
    legacy.push({ ...entry, action: otherMembers.length === 0 ? "delete" : "remove-agent-members" });
  }

  const secretsReadableByPRs = state.secrets
    .filter((s) => s.names.length > 0 && proposeRepos.has(lc(s.repo)))
    .map((s) => ({ repo: s.repo, names: sorted(s.names) }))
    .toSorted((a, b) => byLower(a.repo, b.repo));

  const conflicts: SyncPlan["conflicts"] = [];
  for (const name of DERIVED_TEAMS) {
    for (const m of find(name)?.members ?? []) {
      if (protectedSet.has(lc(m))) conflicts.push({ team: name, account: m, reason: "protected-account-in-derived-team" });
    }
  }
  conflicts.sort((a, b) => byLower(a.team, b.team) || byLower(a.account, b.account));

  // Matched exactly: `card/*` or `Card/**` is another rule, not this one.
  const rulesOf = new Map(state.repos.map((r) => [lc(r.name), r.protections]));
  const protections: SyncPlan["protections"] = sorted([...proposeRepos].map((r) => repoSpelling.get(r) ?? r))
    .flatMap((repo) => AGENT_RULES.filter((rule) => !rulesOf.get(lc(repo))?.includes(rule)).map((rule) => ({ repo, rule })));

  return { teams, legacy, secretsReadableByPRs, unmapped: sorted(unmapped), conflicts, protections };
}
