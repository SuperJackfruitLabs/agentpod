import { describe, expect, test } from "bun:test";
import type { AccessGrants, PrincipalAccess } from "../../auth/org-plane/access-grants";
import { planHash } from "./hash";
import { expandForgeAccess, planForgeSync, type ForgeState } from "./plan";

const NOW = new Date("2026-12-14T00:00:00Z");
const OPTS = { system: "forge" as const, sharedIdentity: "suite-bot", protectedAccounts: ["rakeshgangwar", "renovate-bot"], now: NOW };

const open = Array.from({ length: 31 }, (_, i) => `acme/app-${String(i + 1).padStart(2, "0")}`);
/** Every repo already carries the card and checkpoint rules, so the team tests see no protection to plan. */
const CARD = ["card/**", "superbench/checkpoints/**"];
/** Only the card rule's entries of a plan's protections. */
const cardOnly = (p: { protections: { repo: string; rule: string }[] }) => p.protections.filter((x) => x.rule === "card/**");
const REPOS = [
  ...open.map((name) => ({ name, closed: false, protections: CARD })),
  { name: "acme/workspace", closed: true, protections: CARD },
  { name: "acme/estate", closed: true, protections: CARD },
];
/** REPOS with no branch protection anywhere. */
const BARE = REPOS.map((r) => ({ ...r, protections: [] }));

const person = (principal: string, grants: PrincipalAccess["grants"], over: Partial<PrincipalAccess> = {}): PrincipalAccess => ({
  principal,
  status: "active",
  accounts: { forge: principal },
  grants,
  ...over,
});
const grant = (resource: string, verbs: PrincipalAccess["grants"][number]["verbs"], over = {}) => ({
  system: "forge",
  resource,
  verbs,
  expiresAt: null,
  source: "test",
  ...over,
});
const grants = (...principals: PrincipalAccess[]): AccessGrants => ({ policyVersion: 1, generatedAt: NOW.toISOString(), principals });
const state = (over: Partial<ForgeState> = {}): ForgeState => ({ org: "acme", repos: REPOS, teams: [], secrets: [], ...over });

const coder = person("coder-1", [
  ...open.slice(0, 6).map((r) => grant(r, ["propose"])),
  grant("acme/workspace", ["propose"]),
]);
const reader = person("reader-1", [grant("acme/*", ["read"]), grant("acme/workspace", ["read"])]);

/** The closed team as it should stand for REPOS: the shared identity alone, on the two closed repos. */
const CLOSED_TEAM: ForgeState["teams"][number] = {
  id: 9,
  name: "agents-closed",
  permission: "read",
  includesAll: false,
  members: ["suite-bot"],
  repos: ["acme/estate", "acme/workspace"],
};

const team = (plan: ReturnType<typeof planForgeSync>, name: string) => {
  const t = plan.teams.find((x) => x.name === name);
  if (!t) throw new Error(`no ${name} entry in the plan`);
  return t;
};
const expandWith = (verbs: PrincipalAccess["grants"][number]["verbs"]) =>
  expandForgeAccess(person("x", [grant("acme/app-01", verbs)]), REPOS, "forge", NOW);

describe("expandForgeAccess", () => {
  test("seed shape: 32 read, 7 propose, exact reaches a closed repo, estate stays out", () => {
    const r = expandForgeAccess(reader, REPOS, "forge", NOW);
    expect(r.read).toHaveLength(32);
    expect(r.read).toContain("acme/workspace");
    expect(r.read).not.toContain("acme/estate");
    expect(r.propose).toEqual([]);
    const c = expandForgeAccess(coder, REPOS, "forge", NOW);
    expect(c.propose).toHaveLength(7);
    expect(c.read).toEqual(c.propose);
  });

  test("a wildcard never reaches a closed repo", () => {
    const p = person("coder-1", [grant("acme/*", ["propose"])]);
    const r = expandForgeAccess(p, REPOS, "forge", NOW);
    expect(r.propose).toHaveLength(31);
    expect(r.propose).not.toContain("acme/workspace");
  });

  test("verbs nest: comment and propose imply read; publish and admin imply nothing", () => {
    expect(expandWith(["comment"])).toEqual({ read: ["acme/app-01"], propose: [] });
    expect(expandWith(["propose"])).toEqual({ read: ["acme/app-01"], propose: ["acme/app-01"] });
    expect(expandWith(["publish", "admin"])).toEqual({ read: [], propose: [] });
  });

  test("matching is case-insensitive; expired and other-system grants do not count", () => {
    const p = person("x", [
      grant("ACME/App-01", ["read"]),
      grant("acme/app-02", ["read"], { expiresAt: NOW.toISOString() }),
      grant("acme/app-03", ["read"], { expiresAt: "2026-12-15T00:00:00Z" }),
      grant("acme/app-04", ["read"], { system: "matrix" }),
    ]);
    expect(expandForgeAccess(p, REPOS, "forge", NOW).read).toEqual(["acme/app-01", "acme/app-03"]);
  });

  test("a suspended principal holds nothing", () => {
    expect(expandForgeAccess(person("x", [grant("acme/*", ["propose"])], { status: "suspended" }), REPOS, "forge", NOW)).toEqual({
      read: [],
      propose: [],
    });
  });
});

describe("planForgeSync", () => {
  test("from nothing: creates both derived teams with sorted members and repos", () => {
    const plan = planForgeSync(grants(reader, coder), state(), OPTS);
    const agents = team(plan, "agents");
    const read = team(plan, "agents-read");
    expect(agents).toMatchObject({ permission: "write", create: true, addMembers: ["coder-1", "suite-bot"], removeMembers: [] });
    expect(agents.addRepos).toHaveLength(7);
    expect(read).toMatchObject({ permission: "read", create: true, addMembers: ["coder-1", "reader-1", "suite-bot"] });
    expect(read.addRepos).toHaveLength(32);
    expect(read.addRepos).not.toContain("acme/estate");
    expect(read.addRepos).toEqual(read.addRepos.toSorted());
    expect(plan.legacy).toEqual([]);
    expect(plan.unmapped).toEqual([]);
  });

  test("a suspended principal is dropped", () => {
    const plan = planForgeSync(grants(person("coder-1", [grant("acme/app-01", ["propose"])], { status: "suspended" })), state(), OPTS);
    const agents = team(plan, "agents");
    expect(agents.addMembers).toEqual([]);
    expect(agents.addRepos).toEqual([]);
  });

  test("an active principal with forge grants but no forge account is unmapped", () => {
    const stray = person("zed-1", [grant("acme/app-01", ["read"])], { accounts: {} });
    const second = person("amy-1", [grant("acme/app-01", ["read"])], { accounts: {} });
    const none = person("no-grants", [], { accounts: {} });
    const plan = planForgeSync(grants(stray, second, none), state(), OPTS);
    expect(plan.unmapped).toEqual(["amy-1", "zed-1"]);
  });

  test("renovate-bot in a legacy team: remove-agent-members, never delete, and never touched elsewhere", () => {
    const st = state({
      teams: [
        { id: 1, name: "Owners", permission: "owner", includesAll: true, members: ["rakeshgangwar"], repos: [] },
        { id: 2, name: "suite-writers", permission: "write", includesAll: false, members: ["coder-1", "renovate-bot"], repos: ["acme/app-02", "Acme/App-01"] },
        { id: 3, name: "old-agents", permission: "read", includesAll: false, members: ["coder-1", "suite-bot"], repos: ["acme/estate"] },
        { id: 4, name: "humans", permission: "read", includesAll: false, members: ["rakeshgangwar"], repos: [] },
        {
          id: 5,
          name: "agents",
          permission: "write",
          includesAll: false,
          members: ["renovate-bot", "gone-1"],
          repos: [],
        },
      ],
    });
    const plan = planForgeSync(grants(coder), st, OPTS);
    expect(plan.legacy).toEqual([
      { team: "old-agents", permission: "read", repos: ["acme/estate"], agentMembers: ["coder-1", "suite-bot"], otherMembers: [], action: "delete" },
      {
        team: "suite-writers",
        permission: "write",
        repos: ["Acme/App-01", "acme/app-02"],
        agentMembers: ["coder-1"],
        otherMembers: ["renovate-bot"],
        action: "remove-agent-members",
      },
    ]);
    const agents = team(plan, "agents");
    expect(agents.create).toBe(false);
    expect(agents.removeMembers).toEqual(["gone-1"]);
    expect(agents.addMembers).toEqual(["coder-1", "suite-bot"]);
    expect(plan.conflicts).toEqual([{ team: "agents", account: "renovate-bot", reason: "protected-account-in-derived-team" }]);
  });

  test("a suspended agent in a legacy team is removed with the rest; a team of agents only is deleted", () => {
    const gone = person("gone-1", [], { status: "suspended" });
    const st = state({
      teams: [
        { id: 2, name: "mixed", permission: "write", includesAll: false, members: ["gone-1", "rakeshgangwar"], repos: [] },
        { id: 3, name: "pair", permission: "write", includesAll: false, members: ["coder-1", "gone-1"], repos: [] },
      ],
    });
    const plan = planForgeSync(grants(coder, gone), st, OPTS);
    expect(plan.legacy).toEqual([
      { team: "mixed", permission: "write", repos: [], agentMembers: ["gone-1"], otherMembers: ["rakeshgangwar"], action: "remove-agent-members" },
      { team: "pair", permission: "write", repos: [], agentMembers: ["coder-1", "gone-1"], otherMembers: [], action: "delete" },
    ]);
  });

  test("the shared identity is listed for removal from a legacy team that also has a non-agent member", () => {
    const st = state({
      teams: [{ id: 2, name: "mixed", permission: "write", includesAll: false, members: ["suite-bot", "someone-else"], repos: [] }],
    });
    expect(planForgeSync(grants(coder), st, OPTS).legacy).toEqual([
      { team: "mixed", permission: "write", repos: [], agentMembers: ["suite-bot"], otherMembers: ["someone-else"], action: "remove-agent-members" },
    ]);
  });

  test("an empty legacy team is left alone; a team of protected or other accounts only is left alone", () => {
    const st = state({
      teams: [
        { id: 2, name: "empty", permission: "write", includesAll: false, members: [], repos: ["acme/app-01"] },
        { id: 3, name: "humans", permission: "write", includesAll: false, members: ["rakeshgangwar", "someone-else"], repos: [] },
      ],
    });
    expect(planForgeSync(grants(coder), st, OPTS).legacy).toEqual([]);
  });

  test("permission drift on a derived team is set back; a matching permission adds nothing", () => {
    const g = grants(reader, coder);
    const first = planForgeSync(g, state(), OPTS);
    const mk = (perm: Record<string, "read" | "write">) =>
      first.teams.map((t, i) => ({
        id: i + 10,
        name: t.name,
        permission: perm[t.name] ?? t.permission,
        includesAll: false,
        members: t.addMembers,
        repos: t.addRepos,
      }));
    const drift = planForgeSync(g, state({ teams: mk({ "agents-read": "write", agents: "read" }) }), OPTS);
    expect(team(drift, "agents-read").setPermission).toBe("read");
    expect(team(drift, "agents").setPermission).toBe("write");
    expect(planForgeSync(g, state({ teams: mk({}) }), OPTS).teams).toEqual([]);
  });

  test("idempotence: planning against a state that already matches is empty", () => {
    const g = grants(reader, coder);
    const first = planForgeSync(g, state(), OPTS);
    const teams = first.teams.map((t, i) => ({
      id: i + 10,
      name: t.name,
      permission: t.permission,
      includesAll: false,
      members: t.addMembers,
      repos: t.addRepos,
    }));
    const second = planForgeSync(g, state({ teams }), OPTS);
    expect(second).toEqual({ teams: [], legacy: [], secretsReadableByPRs: [], unmapped: [], conflicts: [], protections: [] });
  });

  test("the forge's spelling is kept and compared case-insensitively", () => {
    const g = grants(person("Coder-1", [grant("acme/app-01", ["propose"])]));
    const st = state({
      repos: [{ name: "Acme/App-01", closed: false, protections: CARD }],
      teams: [
        { id: 1, name: "agents", permission: "write", includesAll: false, members: ["coder-1", "suite-bot"], repos: ["acme/app-01"] },
        { id: 2, name: "agents-read", permission: "read", includesAll: false, members: ["coder-1", "suite-bot"], repos: ["acme/app-01", "Acme/Old"] },
      ],
    });
    const plan = planForgeSync(g, st, OPTS);
    expect(plan.teams).toEqual([
      {
        name: "agents-read",
        permission: "read",
        create: false,
        addMembers: [],
        removeMembers: [],
        addRepos: [],
        removeRepos: ["Acme/Old"],
      },
    ]);
  });

  test("includesAll: true on an existing agents-read is turned off", () => {
    const g = grants(reader);
    const st = state({
      teams: [
        { id: 1, name: "agents", permission: "write", includesAll: false, members: [], repos: [] },
        CLOSED_TEAM,
        {
          id: 2,
          name: "agents-read",
          permission: "read",
          includesAll: true,
          members: ["reader-1", "suite-bot"],
          repos: expandForgeAccess(reader, REPOS, "forge", NOW).read,
        },
      ],
    });
    const plan = planForgeSync(g, st, OPTS);
    expect(plan.teams).toEqual([
      {
        name: "agents-read",
        permission: "read",
        create: false,
        addMembers: [],
        removeMembers: [],
        addRepos: [],
        removeRepos: [],
        setIncludesAll: false,
      },
    ]);
  });

  test("the shared identity is a member of agents and of agents-read, each only while that team has repos; protected accounts are never moved", () => {
    const readOnly = planForgeSync(grants(reader), state(), OPTS);
    expect(team(readOnly, "agents").addMembers).toEqual([]);
    expect(team(readOnly, "agents-read").addMembers).toEqual(["reader-1", "suite-bot"]);
    const nothing = planForgeSync(grants(person("idle-1", [])), state(), OPTS);
    expect(team(nothing, "agents").addMembers).toEqual([]);
    expect(team(nothing, "agents-read").addMembers).toEqual([]);
    const prot = planForgeSync(grants(person("coder-1", [grant("acme/app-01", ["propose"])], { accounts: { forge: "renovate-bot" } })), state(), OPTS);
    expect(team(prot, "agents").addMembers).toEqual(["suite-bot"]);
    expect(team(prot, "agents-read").addMembers).toEqual(["suite-bot"]);
  });

  test("repos in agents that hold Actions secrets are listed, names only", () => {
    const plan = planForgeSync(
      grants(coder),
      state({
        secrets: [
          { repo: "acme/app-01", names: ["TOKEN_B", "TOKEN_A"] },
          { repo: "acme/app-30", names: ["TOKEN_C"] },
          { repo: "acme/app-02", names: [] },
        ],
      }),
      OPTS,
    );
    expect(plan.secretsReadableByPRs).toEqual([{ repo: "acme/app-01", names: ["TOKEN_A", "TOKEN_B"] }]);
  });

  describe("agents-closed", () => {
    test("closed repos: the team is planned with the shared identity alone, even for an agent granted a closed repo exactly", () => {
      const plan = planForgeSync(grants(reader, coder), state(), OPTS);
      expect(team(plan, "agents-closed")).toEqual({
        name: "agents-closed",
        permission: "read",
        create: true,
        addMembers: ["suite-bot"],
        removeMembers: [],
        addRepos: ["acme/estate", "acme/workspace"],
        removeRepos: [],
      });
      expect(plan.teams.map((t) => t.name)).toEqual(["agents", "agents-read", "agents-closed"]);
    });

    test("it is planned from the forge alone: no principals still keeps the shared identity on the closed repos", () => {
      expect(team(planForgeSync(grants(), state(), OPTS), "agents-closed").addMembers).toEqual(["suite-bot"]);
    });

    test("an agent found in it is removed, and it is not a legacy team", () => {
      const st = state({ teams: [{ ...CLOSED_TEAM, members: ["coder-1", "suite-bot", "stranger"] }] });
      const plan = planForgeSync(grants(coder), st, OPTS);
      expect(team(plan, "agents-closed")).toEqual({
        name: "agents-closed",
        permission: "read",
        create: false,
        addMembers: [],
        removeMembers: ["coder-1", "stranger"],
        addRepos: [],
        removeRepos: [],
      });
      expect(plan.legacy).toEqual([]);
    });

    test("a protected account found in it is a conflict and is never moved", () => {
      const st = state({ teams: [{ ...CLOSED_TEAM, members: ["renovate-bot", "suite-bot"] }] });
      const plan = planForgeSync(grants(coder), st, OPTS);
      expect(plan.conflicts).toEqual([{ team: "agents-closed", account: "renovate-bot", reason: "protected-account-in-derived-team" }]);
      expect(plan.teams.find((t) => t.name === "agents-closed")).toBeUndefined();
    });

    test("an open repo in it is removed, a newly closed repo is added, drift is set back", () => {
      const st = state({ teams: [{ ...CLOSED_TEAM, permission: "write", includesAll: true, repos: ["acme/estate", "Acme/App-01"] }] });
      expect(team(planForgeSync(grants(coder), st, OPTS), "agents-closed")).toEqual({
        name: "agents-closed",
        permission: "read",
        create: false,
        addMembers: [],
        removeMembers: [],
        addRepos: ["acme/workspace"],
        removeRepos: ["Acme/App-01"],
        setIncludesAll: false,
        setPermission: "read",
      });
    });

    test("no closed repos: the team is not created; an existing one is emptied of repos and of the shared identity", () => {
      const openOnly = REPOS.filter((r) => !r.closed);
      expect(planForgeSync(grants(coder), state({ repos: openOnly }), OPTS).teams.map((t) => t.name)).toEqual(["agents", "agents-read"]);
      const plan = planForgeSync(grants(coder), state({ repos: openOnly, teams: [CLOSED_TEAM] }), OPTS);
      expect(team(plan, "agents-closed")).toMatchObject({ create: false, addMembers: [], removeMembers: ["suite-bot"], removeRepos: ["acme/estate", "acme/workspace"] });
    });

    test("a second plan against the applied state is empty", () => {
      const first = planForgeSync(grants(coder), state(), OPTS);
      const teams = first.teams.map((t, i) => ({ id: i + 10, name: t.name, permission: t.permission, includesAll: false, members: t.addMembers, repos: t.addRepos }));
      expect(planForgeSync(grants(coder), state({ teams }), OPTS)).toEqual({ teams: [], legacy: [], secretsReadableByPRs: [], unmapped: [], conflicts: [], protections: [] });
    });

    test("the plan hash covers it", () => {
      const settled = state({ teams: [CLOSED_TEAM] });
      const unsettled = state({ teams: [{ ...CLOSED_TEAM, repos: ["acme/estate"] }] });
      expect(planHash(planForgeSync(grants(coder), settled, OPTS))).not.toBe(planHash(planForgeSync(grants(coder), unsettled, OPTS)));
    });
  });
  describe("card branch protection", () => {
    test("plans card protection for agent repos without one", () => {
      const repos = BARE.map((r) => (r.name === "acme/app-02" ? { ...r, name: "Acme/App-02" } : r));
      const plan = planForgeSync(grants(reader, coder), state({ repos }), OPTS);
      expect(cardOnly(plan)).toEqual([
        { repo: "acme/app-01", rule: "card/**" },
        { repo: "Acme/App-02", rule: "card/**" },
        { repo: "acme/app-03", rule: "card/**" },
        { repo: "acme/app-04", rule: "card/**" },
        { repo: "acme/app-05", rule: "card/**" },
        { repo: "acme/app-06", rule: "card/**" },
        { repo: "acme/workspace", rule: "card/**" },
      ]);
    });

    test("plans nothing for a repo that already has card/**", () => {
      const repos = BARE.map((r) =>
        r.name === "acme/app-01" ? { ...r, protections: ["main", "card/**"] } : r.name === "acme/app-02" ? { ...r, protections: ["card/*", "Card/**"] } : r,
      );
      const plan = planForgeSync(grants(person("coder-1", [grant("acme/app-01", ["propose"]), grant("acme/app-02", ["propose"])])), state({ repos }), OPTS);
      // another rule, even a near miss, is not the card rule; the planner never edits or removes one
      expect(cardOnly(plan)).toEqual([{ repo: "acme/app-02", rule: "card/**" }]);
    });

    test("never plans protection for a repo outside the agents team", () => {
      // reader-1 reads every open repo and acme/workspace (closed); no one may propose anywhere
      const readOnly = planForgeSync(grants(reader), state({ repos: BARE }), OPTS);
      expect(readOnly.protections).toEqual([]);
      // a coder on two repos: the closed acme/estate and the other open repos stay unprotected
      const plan = planForgeSync(grants(reader, person("coder-1", [grant("acme/*", ["read"]), grant("acme/app-09", ["propose"])])), state({ repos: BARE }), OPTS);
      expect(cardOnly(plan)).toEqual([{ repo: "acme/app-09", rule: "card/**" }]);
      // an owner/* propose grant never reaches a closed repo, so neither does protection
      const wild = planForgeSync(grants(person("coder-1", [grant("acme/*", ["propose"])])), state({ repos: BARE }), OPTS);
      expect(wild.protections.map((p) => p.repo)).not.toContain("acme/workspace");
      expect(wild.protections.map((p) => p.repo)).not.toContain("acme/estate");
      expect(cardOnly(wild)).toHaveLength(31);
    });

    test("plans checkpoint protection beside card protection", () => {
      const plan = planForgeSync(grants(person("coder-1", [grant("acme/app-01", ["propose"]), grant("acme/app-02", ["propose"])])), state({ repos: BARE }), OPTS);
      expect(plan.protections).toEqual([
        { repo: "acme/app-01", rule: "card/**" },
        { repo: "acme/app-01", rule: "superbench/checkpoints/**" },
        { repo: "acme/app-02", rule: "card/**" },
        { repo: "acme/app-02", rule: "superbench/checkpoints/**" },
      ]);
      // A repo with only the card rule gets only the checkpoint rule; a near miss is another rule.
      const repos = BARE.map((r) =>
        r.name === "acme/app-01" ? { ...r, protections: ["card/**"] } : r.name === "acme/app-02" ? { ...r, protections: ["card/**", "superbench/checkpoints/*"] } : r,
      );
      const partial = planForgeSync(grants(person("coder-1", [grant("acme/app-01", ["propose"]), grant("acme/app-02", ["propose"])])), state({ repos }), OPTS);
      expect(partial.protections).toEqual([
        { repo: "acme/app-01", rule: "superbench/checkpoints/**" },
        { repo: "acme/app-02", rule: "superbench/checkpoints/**" },
      ]);
    });

    test("plans nothing for a repo that has both", () => {
      const repos = BARE.map((r) => (r.name === "acme/app-01" ? { ...r, protections: ["main", "superbench/checkpoints/**", "card/**"] } : r));
      const plan = planForgeSync(grants(person("coder-1", [grant("acme/app-01", ["propose"])])), state({ repos }), OPTS);
      expect(plan.protections).toEqual([]);
    });

    test("never plans checkpoint protection for a repo outside agents", () => {
      expect(planForgeSync(grants(reader), state({ repos: BARE }), OPTS).protections).toEqual([]);
      const wild = planForgeSync(grants(person("coder-1", [grant("acme/*", ["propose"])])), state({ repos: BARE }), OPTS);
      const checkpointed = wild.protections.filter((p) => p.rule === "superbench/checkpoints/**").map((p) => p.repo);
      expect(checkpointed).toEqual(cardOnly(wild).map((p) => p.repo));
      expect(checkpointed).not.toContain("acme/workspace");
      expect(checkpointed).not.toContain("acme/estate");
    });

    test("protections change the plan hash", () => {
      const protectedAll = planForgeSync(grants(coder), state(), OPTS);
      const oneMissing = planForgeSync(grants(coder), state({ repos: REPOS.map((r) => (r.name === "acme/app-03" ? { ...r, protections: [] } : r)) }), OPTS);
      expect(oneMissing.teams).toEqual(protectedAll.teams);
      expect(planHash(oneMissing)).not.toBe(planHash(protectedAll));
    });
  });
});
