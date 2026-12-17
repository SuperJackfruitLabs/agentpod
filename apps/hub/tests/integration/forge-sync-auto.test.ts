/**
 * The automatic forge sync against a scripted forge: off unless `FORGE_SYNC_AUTO` is exactly "1"
 * with the sync settings and a forge; applies a plan whose changes are all derived-team changes
 * (a repo granted or expired), audited change by change as `system:forge-sync-auto`; never applies a
 * plan with a legacy team or a conflict, nor anything when the forge or the plane cannot be read.
 */
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://agentpod:agentpod-dev-password@localhost:5434/agentpod";
process.env.NODE_ENV = "test";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";

import { tenantForOrg } from "../../src/auth/org-plane/tenant";
import type { AccessGrants } from "../../src/auth/org-plane/access-grants";
import { db } from "../../src/db/drizzle";
import { stationAudit } from "../../src/db/schema/audit";
import { tenants } from "../../src/db/schema/tenants";
import { PRINCIPAL_LIST_CAP } from "../../src/auth/org-plane/client";
import { ensurePgMigrations } from "../helpers/pg-migrations";
import { AUTO_SYNC_ACTOR, autoForgeSync, forgeSyncSettings, type AutoForgeSyncDeps } from "../../src/services/forge-sync";

const TOKEN = "admin-token-not-a-secret-auto";
const CFG = { baseUrl: "https://forge.example.test", adminToken: TOKEN };
const SETTINGS = forgeSyncSettings({ FORGE_SYNC_ORG: "acme", FORGE_SYNC_SHARED_IDENTITY: "suite-bot", FORGE_SYNC_PROTECTED: "boss" });
const NOW = new Date("2026-12-17T00:00:00Z");
const ORG = `org_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
let tenantId = "";

type Team = { id: number; name: string; permission: string; includes_all_repositories: boolean; members: string[]; repos: string[] };
let teams: Team[];
let calls: string[];
let failOn: ((method: string, path: string) => number | null) | null;
/** Branch protection rule names per repository, and Actions secret names per repository. */
let rules: Record<string, string[]>;
let secrets: Record<string, string[]>;

/** In step with the grants below: `agents` and `agents-read` hold acme/a for coder-1 and the shared identity. */
function resetForge() {
  teams = [
    { id: 1, name: "Owners", permission: "owner", includes_all_repositories: true, members: ["boss"], repos: [] },
    { id: 2, name: "agents", permission: "write", includes_all_repositories: false, members: ["coder-1", "suite-bot"], repos: ["acme/a"] },
    { id: 3, name: "agents-read", permission: "read", includes_all_repositories: false, members: ["coder-1", "suite-bot"], repos: ["acme/a"] },
  ];
  calls = [];
  failOn = null;
  rules = { "acme/a": ["card/**", "superbench/checkpoints/**"], "acme/b": ["card/**", "superbench/checkpoints/**"] };
  secrets = {};
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const page = (url: URL, all: unknown[]) => json(200, url.searchParams.get("page") === "1" ? all : []);
const teamById = (id: string | undefined): Team => {
  const t = teams.find((x) => x.id === Number(id));
  if (!t) throw new Error(`no team ${id}`);
  return t;
};

const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input);
  const method = init?.method ?? "GET";
  const path = url.pathname.replace("/api/v1", "");
  calls.push(`${method} ${path}`);
  const forced = failOn?.(method, path);
  if (forced) return json(forced, { message: `boom ${TOKEN}` });
  if (method === "GET") {
    if (path === "/orgs/acme/repos") return page(url, [{ full_name: "acme/a", topics: [] }, { full_name: "acme/b", topics: [] }]);
    if (path === "/orgs/acme/teams") return page(url, teams.map(({ members: _m, repos: _r, ...t }) => t));
    const m = path.match(/^\/teams\/(\d+)\/(members|repos)$/);
    if (m) {
      const t = teamById(m[1]);
      return page(url, m[2] === "members" ? t.members.map((login) => ({ login })) : t.repos.map((full_name) => ({ full_name })));
    }
    const bp = path.match(/^\/repos\/(acme\/[^/]+)\/branch_protections$/);
    if (bp) return json(200, (rules[bp[1] ?? ""] ?? []).map((rule_name) => ({ rule_name })));
    const sec = path.match(/^\/repos\/(acme\/[^/]+)\/actions\/secrets$/);
    if (sec) return page(url, (secrets[sec[1] ?? ""] ?? []).map((name) => ({ name })));
    return json(404, {});
  }
  const bpCreate = path.match(/^\/repos\/(acme\/[^/]+)\/branch_protections$/);
  if (method === "POST" && bpCreate) {
    const b: unknown = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
    if (b !== null && typeof b === "object" && "rule_name" in b && typeof b.rule_name === "string") (rules[bpCreate[1] ?? ""] ??= []).push(b.rule_name);
    return json(201, b);
  }
  const link = path.match(/^\/teams\/(\d+)\/(members|repos)\/(.+)$/);
  if (link) {
    const t = teamById(link[1]);
    const list = link[2] === "members" ? t.members : t.repos;
    const item = decodeURIComponent(link[3] ?? "");
    const next = method === "PUT" ? [...list, item] : list.filter((x) => x !== item);
    list.splice(0, list.length, ...next);
  }
  return new Response(null, { status: 204 });
};

type Grant = AccessGrants["principals"][number]["grants"][number];
const proposeA: Grant = { system: "forge", resource: "acme/a", verbs: ["propose"], expiresAt: null, source: "t" };
const readB: Grant = { system: "forge", resource: "acme/b", verbs: ["read"], expiresAt: null, source: "t" };
const grantsOf = (extra: Grant[] = [], others: AccessGrants["principals"] = []): AccessGrants => ({
  policyVersion: 1,
  generatedAt: NOW.toISOString(),
  principals: [{ principal: "prn_one", status: "active", accounts: { forge: "coder-1" }, grants: [proposeA, ...extra] }, ...others],
});
type Plane = ReturnType<AutoForgeSyncDeps["plane"]>;
const planeOf = (g: AccessGrants, ids = ["prn_one"]): (() => Plane) => () => ({
  listPrincipals: async () => ids.map((id) => ({ id, kind: "agent", handle: id, displayName: null, organizationId: null, suspended: false, grant: null })),
  accessGrants: async () => g,
});

function deps(over: Partial<AutoForgeSyncDeps> = {}): AutoForgeSyncDeps {
  return {
    vars: { FORGE_SYNC_AUTO: "1" },
    forge: CFG,
    settings: SETTINGS,
    plane: planeOf(grantsOf()),
    auditTenant: async () => tenantId,
    fetchImpl,
    now: () => NOW,
    ...over,
  };
}
const mutations = () => calls.filter((c) => !c.startsWith("GET "));
const auditRows = async () => db.select().from(stationAudit).where(eq(stationAudit.tenantId, tenantId));

const spies: ReturnType<typeof spyOn>[] = [];
let logged: string[] = [];
beforeAll(async () => {
  await ensurePgMigrations();
  const t = await tenantForOrg({ org: ORG, ent: ["agentpod"] });
  if (!t.ok) throw new Error("tenant resolution refused");
  tenantId = t.tenantId;
});
beforeEach(async () => {
  resetForge();
  await db.delete(stationAudit).where(eq(stationAudit.tenantId, tenantId));
  logged = [];
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    spies.push(
      spyOn(console, m).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
      }),
    );
  }
});
afterEach(() => {
  for (const sp of spies.splice(0)) sp.mockRestore();
});
afterAll(async () => {
  await db.delete(stationAudit).where(eq(stationAudit.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));
});

describe("autoForgeSync: the setting", () => {
  test("off unless FORGE_SYNC_AUTO is exactly 1: unset, true, yes, 0 and 11 read nothing", async () => {
    for (const v of [undefined, "true", "yes", "0", "11", "on"]) {
      const out = await autoForgeSync(deps({ vars: { FORGE_SYNC_AUTO: v }, plane: planeOf(grantsOf([{ ...proposeA, resource: "acme/b", verbs: ["read"] }])) }));
      expect(out).toEqual({ applied: false, reason: "off", hash: null });
    }
    expect(calls).toEqual([]);
  });

  test("off without the sync settings or without a forge, even with 1", async () => {
    expect((await autoForgeSync(deps({ settings: null }))).reason).toBe("off");
    expect((await autoForgeSync(deps({ forge: null }))).reason).toBe("off");
    expect(calls).toEqual([]);
  });
});

describe("autoForgeSync: what it applies", () => {
  test("a repo newly granted for read is added to agents-read, audited as the system actor", async () => {
    const out = await autoForgeSync(deps({ plane: planeOf(grantsOf([{ system: "forge", resource: "acme/b", verbs: ["read"], expiresAt: null, source: "t" }])) }));
    expect(out.applied).toBe(true);
    expect(out.reason).toBe("applied");
    expect(out.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(mutations()).toEqual(["PUT /teams/3/repos/acme/b"]);
    expect(teams.find((t) => t.name === "agents-read")?.repos).toEqual(["acme/a", "acme/b"]);
    const rows = await auditRows();
    expect(rows.map((r) => [r.userId, r.verb, r.stationKey, r.result, r.paramsSummary])).toEqual([
      [AUTO_SYNC_ACTOR, "forge.sync.change", "forge-sync", "ok", { actor: AUTO_SYNC_ACTOR, system: "forge-sync", action: "add repo acme/b to agents-read" }],
    ]);
    // A second sweep finds the fence in step.
    calls = [];
    const again = await autoForgeSync(deps({ plane: planeOf(grantsOf([{ system: "forge", resource: "acme/b", verbs: ["read"], expiresAt: null, source: "t" }])) }));
    expect(again.reason).toBe("no-change");
    expect(mutations()).toEqual([]);
  });

  test("a grant that expired takes its repo out of agents-read", async () => {
    teams[2]?.repos.push("acme/b");
    const expired: Grant = { system: "forge", resource: "acme/b", verbs: ["read"], expiresAt: "2026-12-16T23:59:59Z", source: "t" };
    const out = await autoForgeSync(deps({ plane: planeOf(grantsOf([expired])) }));
    expect(out).toMatchObject({ applied: true, reason: "applied" });
    expect(mutations()).toEqual(["DELETE /teams/3/repos/acme/b"]);
    expect((await auditRows()).map((r) => (r.paramsSummary as { action?: string }).action)).toEqual(["remove repo acme/b from agents-read"]);
  });

  test("a protections-only plan (a repo in agents lost its card/** rule) is applied and audited", async () => {
    rules["acme/a"] = ["superbench/checkpoints/**"];
    const out = await autoForgeSync(deps());
    expect(out).toMatchObject({ applied: true, reason: "applied", changes: ["protect card/** on acme/a"] });
    expect(mutations()).toEqual(["POST /repos/acme/a/branch_protections"]);
    expect((await auditRows()).map((r) => [r.userId, (r.paramsSummary as { action?: string }).action])).toEqual([[AUTO_SYNC_ACTOR, "protect card/** on acme/a"]]);
  });

  test("a principal with grants but no forge account (unmapped) does not hold the plan; it is reported and logged", async () => {
    const unmapped = { principal: "prn_nofor", status: "active" as const, accounts: {}, grants: [{ system: "forge", resource: "acme/a", verbs: ["read" as const], expiresAt: null, source: "t" }] };
    const out = await autoForgeSync(deps({ plane: planeOf(grantsOf([readB], [unmapped]), ["prn_one", "prn_nofor"]) }));
    expect(out).toMatchObject({ applied: true, reason: "applied", unmapped: ["prn_nofor"], secretsReadableByPRs: [] });
    expect(mutations()).toEqual(["PUT /teams/3/repos/acme/b"]);
    expect(logged.join("\n")).toContain("prn_nofor");
  });

  test("secrets already readable on a repo agents could already propose to do not hold a plan that adds none", async () => {
    secrets["acme/a"] = ["DEPLOY_KEY"];
    const out = await autoForgeSync(deps({ plane: planeOf(grantsOf([readB])) }));
    expect(out).toMatchObject({ applied: true, reason: "applied", secretsReadableByPRs: [{ repo: "acme/a", names: ["DEPLOY_KEY"] }] });
    expect(mutations()).toEqual(["PUT /teams/3/repos/acme/b"]);
  });

  test("an unchanged plan is no-change: nothing written to the forge or the audit log", async () => {
    const out = await autoForgeSync(deps());
    expect(out.applied).toBe(false);
    expect(out.reason).toBe("no-change");
    expect(out.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(mutations()).toEqual([]);
    expect(await auditRows()).toEqual([]);
  });
});

/** The plane with acme/b also granted for read: a derived change the guards below must hold back. */
const withB = () => planeOf(grantsOf([readB]));
/** A plane whose principal list cannot be read. */
const downPlane = () => ({
  listPrincipals: async (): Promise<never> => {
    throw new Error("plane down");
  },
  accessGrants: async () => grantsOf(),
});

describe("autoForgeSync: what it leaves for the operator", () => {
  test("a plan that makes a repo's Actions secrets readable by agents' pull requests is held whole: nothing written", async () => {
    secrets["acme/b"] = ["NPM_TOKEN", "DEPLOY_KEY"];
    const proposeB: Grant = { system: "forge", resource: "acme/b", verbs: ["propose"], expiresAt: null, source: "t" };
    const out = await autoForgeSync(deps({ plane: planeOf(grantsOf([proposeB])) }));
    expect(out.applied).toBe(false);
    expect(out.reason).toBe("secrets");
    expect(out.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(out.secretsReadableByPRs).toEqual([{ repo: "acme/b", names: ["DEPLOY_KEY", "NPM_TOKEN"] }]);
    expect(mutations()).toEqual([]);
    expect(await auditRows()).toEqual([]);
    const said = logged.filter((l) => l.includes("acme/b"));
    expect(said.length).toBe(1);
    // The same plan on the next sweep is not logged again.
    await autoForgeSync(deps({ plane: planeOf(grantsOf([proposeB])) }));
    expect(logged.filter((l) => l.includes("acme/b")).length).toBe(1);
    expect(mutations()).toEqual([]);
  });


  test("a legacy team holding an agent: nothing applied, derived changes included", async () => {
    teams.push({ id: 4, name: "developers", permission: "write", includes_all_repositories: false, members: ["coder-1", "alice"], repos: ["acme/a"] });
    const out = await autoForgeSync(deps({ plane: withB() }));
    expect(out.applied).toBe(false);
    expect(out.reason).toBe("legacy");
    expect(out.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(mutations()).toEqual([]);
    expect(await auditRows()).toEqual([]);
    expect(teams.find((t) => t.name === "developers")?.members).toEqual(["coder-1", "alice"]);
  });

  test("a protected account inside a derived team (a conflict): nothing applied", async () => {
    teams[2]?.members.push("boss");
    const out = await autoForgeSync(deps({ plane: withB() }));
    expect(out).toMatchObject({ applied: false, reason: "conflicts" });
    expect(mutations()).toEqual([]);
    expect(await auditRows()).toEqual([]);
  });

  test("a forge read failure: read-failed, nothing applied, no token logged", async () => {
    failOn = (_m, p) => (p === "/teams/3/members" ? 500 : null);
    const out = await autoForgeSync(deps({ plane: withB() }));
    expect(out).toEqual({ applied: false, reason: "read-failed", hash: null });
    expect(mutations()).toEqual([]);
    expect(logged.join("\n")).not.toContain(TOKEN);
  });

  test("a plane read failure: read-failed, the forge is not even read", async () => {
    const out = await autoForgeSync(deps({ plane: downPlane }));
    expect(out).toEqual({ applied: false, reason: "read-failed", hash: null });
    expect(calls).toEqual([]);
  });

  test("an empty plane answer while the derived teams have members: read-failed, nobody removed", async () => {
    const out = await autoForgeSync(deps({ plane: planeOf(grantsOf(), []) }));
    expect(out).toEqual({ applied: false, reason: "read-failed", hash: null });
    expect(mutations()).toEqual([]);
  });

  test("a principal list at the plane's read cap may be truncated: read-failed, nobody removed", async () => {
    // 500 agents, every one still granted acme/a; the forge's agents-read also holds a 501st member
    // the capped list left out. Reading the list as complete would remove that member.
    const many: AccessGrants["principals"] = Array.from({ length: PRINCIPAL_LIST_CAP }, (_, i) => ({
      principal: `prn_m${i}`,
      status: "active" as const,
      accounts: { forge: `coder-m${i}` },
      grants: [{ system: "forge", resource: "acme/a", verbs: ["read" as const], expiresAt: null, source: "t" }],
    }));
    const plane = planeOf({ policyVersion: 1, generatedAt: NOW.toISOString(), principals: many }, many.map((p) => p.principal));
    const read = teams[2];
    if (!read) throw new Error("no agents-read");
    read.members.push(...many.map((p) => p.accounts.forge ?? ""), "coder-left-out");
    const out = await autoForgeSync(deps({ plane }));
    expect(out).toEqual({ applied: false, reason: "read-failed", hash: null });
    expect(mutations()).toEqual([]);
    expect(await auditRows()).toEqual([]);
    expect(logged.join("\n")).toContain("truncated");
  });

  test("no workspace to audit under: nothing applied", async () => {
    const out = await autoForgeSync(deps({ plane: withB(), auditTenant: async () => null }));
    expect(out.applied).toBe(false);
    expect(out.reason).toBe("read-failed");
    expect(mutations()).toEqual([]);
  });

  test("a forge refusal mid-apply stops there and is audited as an error", async () => {
    failOn = (m) => (m === "PUT" ? 403 : null);
    const out = await autoForgeSync(deps({ plane: withB() }));
    expect(out).toMatchObject({ applied: false, reason: "apply-failed" });
    const rows = await auditRows();
    expect(rows.map((r) => [r.userId, r.result])).toEqual([[AUTO_SYNC_ACTOR, "error"]]);
    expect(logged.join("\n")).not.toContain(TOKEN);
  });
});
