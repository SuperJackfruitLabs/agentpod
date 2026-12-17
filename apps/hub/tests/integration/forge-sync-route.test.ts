/**
 * The forge sync route against a scripted forge: GET plans and writes nothing; POST applies only the
 * plan whose hash the caller confirms, card protection before grants before removals before legacy
 * actions; a read failure
 * answers 503 with nothing applied; the admin token appears nowhere.
 */
process.env.DATABASE_URL =
  process.env.DATABASE_URL || "postgres://agentpod:agentpod-dev-password@localhost:5434/agentpod";
process.env.NODE_ENV = "test";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { db } from "../../src/db/drizzle";
import { stationAudit } from "../../src/db/schema/audit";
import { BOOTSTRAP_TENANT_ID } from "../../src/db/schema/tenants";
import type { AuthUser } from "../../src/auth/middleware";
import { createForgeSyncRoutes, forgeSyncSettings } from "../../src/routes/forge-sync";
import { PRINCIPAL_LIST_CAP } from "../../src/auth/org-plane/client";
import { ensurePgMigrations } from "../helpers/pg-migrations";
import { createTestUser, deleteTestUser } from "../helpers/database";

const PlanAnswer = z.object({
  hash: z.string(),
  plan: z.object({
    teams: z.array(z.object({ name: z.string(), addMembers: z.array(z.string()) })),
    legacy: z.array(z.unknown()),
    secretsReadableByPRs: z.array(z.unknown()),
    protections: z.array(z.object({ repo: z.string(), rule: z.string() })),
  }),
});
const ApplyFailure = z.object({ applied: z.array(z.string()), failed: z.string() });
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object";
/** The `error` code of a refusal. */
const errorOf = async (r: Response): Promise<unknown> => {
  const body: unknown = await r.json();
  return isObject(body) ? body.error : undefined;
};
/** The hash of the plan GET answers now. */
const hashOf = async (a: Hono): Promise<string> => PlanAnswer.parse(await (await a.request("/api/forge/sync")).json()).hash;
const RUN = crypto.randomUUID().slice(0, 8);
const ADMIN = `prn_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
const TOKEN = "admin-token-not-a-secret-xyz";
const CFG = { baseUrl: "https://forge.example.test", adminToken: TOKEN };
const SETTINGS = forgeSyncSettings({ FORGE_SYNC_ORG: "acme", FORGE_SYNC_SHARED_IDENTITY: "suite-bot", FORGE_SYNC_PROTECTED: "boss" });

type Team = { id: number; name: string; permission: string; includes_all_repositories: boolean; members: string[]; repos: string[] };
let teams: Team[];
/** Branch protection rule names per repository; `bodies` keeps what each create sent. */
let protections: Record<string, string[]>;
let protectionBodies: unknown[];
let calls: string[];
let failOn: ((method: string, path: string) => number | null) | null;
let nextId: number;

function resetForge() {
  teams = [
    { id: 1, name: "Owners", permission: "owner", includes_all_repositories: true, members: ["boss"], repos: [] },
    { id: 2, name: "legacy", permission: "write", includes_all_repositories: false, members: ["coder-1"], repos: ["acme/a"] },
  ];
  protections = { "acme/a": ["main"], "acme/b": [] };
  protectionBodies = [];
  calls = [];
  failOn = null;
  nextId = 10;
}

const teamById = (id: string | undefined): Team => {
  const t = teams.find((x) => x.id === Number(id));
  if (!t) throw new Error(`no team ${id}`);
  return t;
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const page = (url: URL, all: unknown[]) => json(200, url.searchParams.get("page") === "1" ? all : []);

const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input);
  const method = init?.method ?? "GET";
  const path = url.pathname.replace("/api/v1", "");
  calls.push(`${method} ${path}`);
  expect(new Headers(init?.headers).get("Authorization")).toBe(`token ${TOKEN}`);
  const forced = failOn?.(method, path);
  if (forced) return json(forced, { message: `boom ${TOKEN}` });
  if (method === "GET") {
    if (path === "/orgs/acme/repos") return page(url, [{ full_name: "acme/a", topics: [] }, { full_name: "acme/b" }]);
    if (path === "/repos/acme/b/topics") return json(200, { topics: ["agents-closed"] });
    if (path === "/orgs/acme/teams") return page(url, teams.map(({ members: _m, repos: _r, ...t }) => t));
    const m = path.match(/^\/teams\/(\d+)\/(members|repos)$/);
    if (m) {
      const t = teamById(m[1]);
      return page(url, m[2] === "members" ? t.members.map((login) => ({ login })) : t.repos.map((full_name) => ({ full_name })));
    }
    const bp = path.match(/^\/repos\/(acme\/[^/]+)\/branch_protections$/);
    if (bp) return json(200, (protections[bp[1] ?? ""] ?? []).map((rule_name) => ({ rule_name, branch_name: rule_name })));
    if (path.endsWith("/actions/secrets")) return path.includes("acme/a") ? page(url, [{ name: "DEPLOY_KEY" }]) : json(404, {});
    return json(404, {});
  }
  if (method === "POST" && path === "/orgs/acme/teams") {
    const b = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
    expect(b.includes_all_repositories).toBe(false);
    teams.push({ id: nextId++, name: b.name, permission: b.permission, includes_all_repositories: false, members: [], repos: [] });
    return json(201, { id: nextId - 1 });
  }
  const bpCreate = path.match(/^\/repos\/(acme\/[^/]+)\/branch_protections$/);
  if (method === "POST" && bpCreate) {
    const b: unknown = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
    protectionBodies.push(b);
    if (isObject(b) && typeof b.rule_name === "string") (protections[bpCreate[1] ?? ""] ??= []).push(b.rule_name);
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
  if (method === "DELETE" && /^\/teams\/\d+$/.test(path)) teams = teams.filter((t) => `/teams/${t.id}` !== path);
  return new Response(null, { status: 204 });
};

const grants = {
  policyVersion: 1,
  generatedAt: "2026-12-14T00:00:00Z",
  principals: [
    {
      principal: "prn_one",
      status: "active" as const,
      accounts: { forge: "coder-1" },
      grants: [{ system: "forge", resource: "acme/a", verbs: ["propose" as const], expiresAt: null, source: "t" }],
    },
  ],
};
type Plane = ReturnType<Parameters<typeof createForgeSyncRoutes>[0]["plane"]>;
const planeStub = (ids: string[], onGrants?: () => void): (() => Plane) => () => ({
  listPrincipals: async () => ids.map((id) => ({ id, kind: "agent", handle: id, displayName: null, organizationId: null, suspended: false, grant: null })),
  accessGrants: async () => {
    onGrants?.();
    return grants;
  },
});
const plane = planeStub(["prn_one"]);

function app(over: { user?: Partial<AuthUser>; settings?: typeof SETTINGS; forge?: typeof CFG | null; plane?: typeof plane } = {}) {
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("user", { authType: "api_key", tenantId: BOOTSTRAP_TENANT_ID, id: ADMIN, workspaceRole: "admin", ...over.user } as AuthUser);
    await next();
  });
  a.route(
    "/api",
    createForgeSyncRoutes({
      forge: over.forge === undefined ? CFG : over.forge,
      settings: over.settings === undefined ? SETTINGS : over.settings,
      plane: over.plane ?? plane,
      fetchImpl,
      now: () => new Date("2026-12-14T00:00:00Z"),
    }),
  );
  return a;
}
/** The audit rows for the card and checkpoint rules created on acme/a. */
const protectRows = async () =>
  (await db.select().from(stationAudit).where(and(eq(stationAudit.userId, ADMIN), eq(stationAudit.stationKey, "forge-sync")))).filter(
    (r) => ["protect card/** on acme/a", "protect superbench/checkpoints/** on acme/a"].includes((r.paramsSummary as { action?: string }).action ?? ""),
  );
const mutations = () => calls.filter((c) => !c.startsWith("GET "));
const post = (a: Hono, body: unknown) =>
  a.request("/api/forge/sync", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

beforeAll(async () => {
  await ensurePgMigrations();
  await createTestUser({ id: ADMIN, email: `${ADMIN}@example.com`, name: `FS admin ${RUN}` });
});
const spies: ReturnType<typeof spyOn>[] = [];
let logged: string[] = [];
beforeEach(() => {
  resetForge();
  logged = [];
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    spies.push(spyOn(console, m).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    }));
  }
});
afterEach(() => {
  for (const sp of spies.splice(0)) sp.mockRestore();
});
afterAll(async () => {
  await db.delete(stationAudit).where(and(eq(stationAudit.userId, ADMIN), eq(stationAudit.stationKey, "forge-sync")));
  await deleteTestUser(ADMIN);
});

describe("GET /api/forge/sync", () => {
  test("returns the plan and its hash, and writes nothing", async () => {
    const res = await app().request("/api/forge/sync");
    expect(res.status).toBe(200);
    const raw: unknown = await res.json();
    const body = PlanAnswer.parse(raw);
    expect(body.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(body.plan.teams.map((t: { name: string }) => t.name)).toEqual(["agents", "agents-read", "agents-closed"]);
    // the closed repository stays visible to the shared identity alone
    expect(body.plan.teams[2]?.addMembers).toEqual(["suite-bot"]);
    expect(body.plan.teams[0]?.addMembers).toEqual(["coder-1", "suite-bot"]);
    expect(body.plan.legacy).toEqual([{ team: "legacy", permission: "write", repos: ["acme/a"], agentMembers: ["coder-1"], otherMembers: [], action: "delete" }]);
    expect(body.plan.secretsReadableByPRs).toEqual([{ repo: "acme/a", names: ["DEPLOY_KEY"] }]);
    expect(mutations()).toEqual([]);
    expect(JSON.stringify(raw)).not.toContain(TOKEN);
  });

  test("a forge failure mid-read answers 503, nothing applied, no token", async () => {
    failOn = (_m, p) => (p === "/teams/2/members" ? 500 : null);
    const res = await app().request("/api/forge/sync");
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain(TOKEN);
    expect(mutations()).toEqual([]);
    expect(logged.join("\n")).not.toContain(TOKEN);
  });

  test("a plane failure answers 503 and reads nothing from the forge", async () => {
    const res = await app({ plane: () => ({ listPrincipals: async () => { throw new Error("plane down"); }, accessGrants: async () => grants }) }).request("/api/forge/sync");
    expect(res.status).toBe(503);
    expect(calls).toEqual([]);
  });

  test("an empty plane answer while the derived teams have members is 503 forge-sync-no-principals (GET and POST)", async () => {
    teams.push({ id: 5, name: "agents", permission: "write", includes_all_repositories: false, members: ["coder-1"], repos: [] });
    const a = app({ plane: planeStub([]) });
    const g = await a.request("/api/forge/sync");
    expect(g.status).toBe(503);
    expect(await errorOf(g)).toBe("forge-sync-no-principals");
    const p = await post(a, { confirm: "a".repeat(64) });
    expect(p.status).toBe(503);
    expect(await errorOf(p)).toBe("forge-sync-no-principals");
    expect(mutations()).toEqual([]);
  });

  test("a principal list at the plane's read cap is refused as possibly truncated (GET and POST), nothing applied", async () => {
    const ids = Array.from({ length: PRINCIPAL_LIST_CAP }, (_, i) => `prn_cap${i}`);
    const a = app({ plane: planeStub(ids) });
    const g = await a.request("/api/forge/sync");
    expect(g.status).toBe(503);
    expect(await errorOf(g)).toBe("forge-sync-truncated");
    const p = await post(a, { confirm: "a".repeat(64) });
    expect(p.status).toBe(503);
    expect(await errorOf(p)).toBe("forge-sync-truncated");
    expect(mutations()).toEqual([]);
  });

  test("only the hub operator: another workspace's admin is 403 on GET and POST with nothing read", async () => {
    const other = app({ user: { authType: "org_plane", org: "org_other", workspaceRole: "admin" } });
    expect((await other.request("/api/forge/sync")).status).toBe(403);
    expect((await post(other, { confirm: "a".repeat(64) })).status).toBe(403);
    expect(calls).toEqual([]);
    expect((await app().request("/api/forge/sync")).status).toBe(200);
  });

  test("503 forge-sync-not-configured without settings or forge; 403 for a member", async () => {
    expect((await app({ settings: null }).request("/api/forge/sync")).status).toBe(503);
    const r = await app({ forge: null }).request("/api/forge/sync");
    expect(r.status).toBe(503);
    expect(await errorOf(r)).toBe("forge-sync-not-configured");
    expect((await app({ user: { authType: "org_plane", workspaceRole: "member" } }).request("/api/forge/sync")).status).toBe(403);
    expect(forgeSyncSettings({ FORGE_SYNC_ORG: "acme" })).toBeNull();
  });

  test("with no agents the grants call is skipped and the plan is the legacy cleanup only", async () => {
    let asked = 0;
    const res = await app({ plane: planeStub([], () => asked++) }).request("/api/forge/sync");
    expect(res.status).toBe(200);
    expect(asked).toBe(0);
  });
});

describe("POST /api/forge/sync", () => {
  test("a stale hash is 409 plan-changed and calls nothing", async () => {
    const res = await post(app(), { confirm: "0".repeat(64) });
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBe("plan-changed");
    expect(mutations()).toEqual([]);
  });

  test("a plan with conflicts is 409 conflicts and calls nothing", async () => {
    teams.push({ id: 5, name: "agents", permission: "write", includes_all_repositories: false, members: ["boss"], repos: [] });
    const a = app();
    const hash = await hashOf(a);
    const res = await post(a, { confirm: hash });
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBe("conflicts");
    expect(mutations()).toEqual([]);
  });

  test("applies card protection, then grants, then removals, then legacy actions, and audits each change", async () => {
    // an existing agents team with a stale member and repo gives removals something to do
    teams.push({ id: 5, name: "agents", permission: "write", includes_all_repositories: false, members: ["old-bot"], repos: ["acme/zzz"] });
    const a = app();
    const hash = await hashOf(a);
    calls = [];
    const res = await post(a, { confirm: hash });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain(TOKEN);
    expect(logged.join("\n")).not.toContain(TOKEN);
    const m = mutations();
    const idx = (re: RegExp) => m.findIndex((c) => re.test(c));
    const last = (re: RegExp) => m.map((c) => re.test(c)).lastIndexOf(true);
    // card and checkpoint branches protected before any agent may write
    expect(m.slice(0, 2)).toEqual(["POST /repos/acme/a/branch_protections", "POST /repos/acme/a/branch_protections"]);
    expect(m[2]).toBe("POST /orgs/acme/teams"); // then agents-read is created
    expect(last(/^(POST|PUT)/)).toBeLessThan(idx(/^DELETE \/teams\/5\/repos/));
    expect(idx(/^DELETE \/teams\/5\/repos/)).toBeLessThan(idx(/^DELETE \/teams\/5\/members/));
    expect(last(/^DELETE \/teams\/5\//)).toBeLessThan(idx(/^DELETE \/teams\/2$/));
    expect(m[m.length - 1]).toBe("DELETE /teams/2");
    const rows = await db.select().from(stationAudit).where(and(eq(stationAudit.userId, ADMIN), eq(stationAudit.stationKey, "forge-sync")));
    expect(rows.length).toBe(m.length);
    expect(rows.every((r) => r.result === "ok" && (r.paramsSummary as { system?: string }).system === "forge-sync")).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(TOKEN);
    // the forge now matches: the plan is empty
    const again = PlanAnswer.parse(await (await a.request("/api/forge/sync")).json());
    expect(again.plan.teams).toEqual([]);
    expect(again.plan.legacy).toEqual([]);
  });

  test("creates the card and checkpoint rules once per planned repo and audits them; the next plan has none", async () => {
    const a = app();
    const planned = PlanAnswer.parse(await (await a.request("/api/forge/sync")).json());
    // acme/a is the only repo an agent may propose on; its other rule does not count, closed acme/b is never planned
    expect(planned.plan.protections).toEqual([{ repo: "acme/a", rule: "card/**" }, { repo: "acme/a", rule: "superbench/checkpoints/**" }]);
    const before = (await protectRows()).length;
    calls = [];
    const res = await post(a, { confirm: planned.hash });
    expect(res.status).toBe(200);
    expect(mutations().filter((c) => c.includes("branch_protections")))
      .toEqual(["POST /repos/acme/a/branch_protections", "POST /repos/acme/a/branch_protections"]);
    expect(protectionBodies).toEqual([{ rule_name: "card/**", enable_push: true, enable_push_whitelist: false },
      { rule_name: "superbench/checkpoints/**", enable_push: true, enable_push_whitelist: false }]);
    expect(protections).toEqual({ "acme/a": ["main", "card/**", "superbench/checkpoints/**"], "acme/b": [] });
    const after = await protectRows();
    expect(after.length).toBe(before + 2);
    expect(after.every((r) => r.result === "ok")).toBe(true);
    const again = PlanAnswer.parse(await (await a.request("/api/forge/sync")).json());
    expect(again.plan.protections).toEqual([]);
  });

  test("stops at the first failed call and reports what was applied", async () => {
    const a = app();
    const hash = await hashOf(a);
    calls = [];
    failOn = (m, p) => (m === "PUT" && p.includes("/members/") ? 500 : null);
    const res = await post(a, { confirm: hash });
    expect(res.status).toBe(502);
    const raw: unknown = await res.json();
    const body = ApplyFailure.parse(raw);
    expect(body.applied.slice(0, 2)).toEqual(["protect card/** on acme/a", "protect superbench/checkpoints/** on acme/a"]);
    expect(body.applied.slice(2).every((x) => x.startsWith("create team"))).toBe(true);
    expect(body.failed).toMatch(/^add member/);
    expect(JSON.stringify(raw)).not.toContain(TOKEN);
    expect(logged.join("\n")).not.toContain(TOKEN);
    expect(mutations().filter((c) => c.startsWith("DELETE"))).toEqual([]);
  });

  test("a forge failure on the re-read answers 503 with nothing applied", async () => {
    const a = app();
    const hash = await hashOf(a);
    calls = [];
    failOn = (_m, p) => (p === "/orgs/acme/teams" ? 500 : null);
    const res = await post(a, { confirm: hash });
    expect(res.status).toBe(503);
    expect(mutations()).toEqual([]);
    expect(logged.join("\n")).not.toContain(TOKEN);
  });

  test("a body without a hash is 400", async () => {
    expect((await post(app(), {})).status).toBe(400);
  });
});
