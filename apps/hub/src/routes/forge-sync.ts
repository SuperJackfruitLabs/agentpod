/**
 * The forge fence, planned and applied from the organization plane's access grants.
 *
 *   GET  /api/forge/sync   the plan and its hash; never writes
 *   POST /api/forge/sync   body `{ confirm: <hash> }`: apply the plan whose hash the caller confirms
 *
 * Authority: the hub operator seat (`isHubOperator`), because the route acts on one forge organization
 * with the hub's single forge admin token and the home workspace's principals; another workspace's
 * admin has no business driving it. There is no station here, so `requireIssueCredentials` has nothing
 * to scope to. A POST
 * recomputes the plan and refuses unless its hash equals `confirm`, so nothing changes between the
 * check and the apply; a plan with conflicts is never applied. Any failure to read the forge or the
 * plane answers 503 with a fixed reason and applies nothing. The admin token is never returned or
 * logged; error bodies carry fixed text.
 *
 * Configured by `FORGE_SYNC_ORG`, `FORGE_SYNC_SHARED_IDENTITY` and `FORGE_SYNC_PROTECTED` (a comma
 * list of accounts the sync never touches: include any human or bot account in the org besides
 * `Owners` members, which the plan never moves). Missing any of them, or the forge admin credential,
 * answers 503 `forge-sync-not-configured`.
 */
import { Hono, type Context } from "hono";
import { z } from "zod";

import { db } from "../db/drizzle";
import { isHubOperator } from "../auth/workspace-authority";
import type { AuthUser } from "../auth/middleware";
import { recordAudit } from "../services/audit";
import type { FetchLike, ForgeConfig } from "../services/forge";
import {
  applyForgeSync,
  ForgeSyncApplyError,
  planForgeSync,
  planHash,
  readForgeState,
  type SyncPlan,
} from "../services/forge-sync";
import type { OrgPlaneClient } from "../auth/org-plane/client";
import { createLogger } from "../utils/logger";

const log = createLogger("forge-sync-route");

export interface ForgeSyncSettings {
  org: string;
  sharedIdentity: string;
  protectedAccounts: string[];
}

/** The settings from an environment map, or null when any is missing. */
export function forgeSyncSettings(vars: Record<string, string | undefined>): ForgeSyncSettings | null {
  const org = vars.FORGE_SYNC_ORG?.trim();
  const sharedIdentity = vars.FORGE_SYNC_SHARED_IDENTITY?.trim();
  const protectedAccounts = (vars.FORGE_SYNC_PROTECTED ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return org && sharedIdentity && protectedAccounts.length > 0 ? { org, sharedIdentity, protectedAccounts } : null;
}

export interface ForgeSyncDeps {
  forge: ForgeConfig | null;
  settings: ForgeSyncSettings | null;
  plane: () => Pick<OrgPlaneClient, "listPrincipals" | "accessGrants">;
  fetchImpl?: FetchLike;
  now?: () => Date;
}

const ConfirmBody = z.object({ confirm: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

const MESSAGES: Record<string, string> = {
  "forge-sync-not-configured": "Forge sync is not configured on this hub.",
  "forge-sync-unreadable": "The forge or the organization plane could not be read; nothing was applied.",
  "forge-sync-no-principals":
    "The organization plane lists no agents with grants while the derived teams have members; refusing to plan their removal.",
  "plan-changed": "The plan changed since it was checked; run the check again.",
  conflicts: "The plan has conflicts (protected accounts inside a derived team); resolve them first.",
  "apply-failed": "The forge refused a change; the run stopped there.",
};
const fail = (c: Context, status: 409 | 502 | 503, code: string, extra: Record<string, unknown> = {}) =>
  c.json({ error: code, message: MESSAGES[code] ?? code, ...extra }, status);

const refusal = (c: Context, r: "unreadable" | "no-principals") =>
  r === "no-principals" ? fail(c, 503, "forge-sync-no-principals") : fail(c, 503, "forge-sync-unreadable");

export function createForgeSyncRoutes(deps: ForgeSyncDeps) {
  async function authorise(
    c: Context,
  ): Promise<{ user: AuthUser; forge: ForgeConfig; settings: ForgeSyncSettings } | Response> {
    const user = c.get("user") as AuthUser | undefined;
    if (!user || user.id === "anonymous") return c.json({ error: "unauthorized", message: "Sign in." }, 401);
    if (!(await isHubOperator(c))) {
      return c.json({ error: "hub_operator_required", message: "The forge fence is the hub operator's to sync." }, 403);
    }
    if (!deps.forge || !deps.settings) return fail(c, 503, "forge-sync-not-configured");
    return { user, forge: deps.forge, settings: deps.settings };
  }

  /** The plan for now, or null when either source could not be read. */
  async function computePlan(
    forge: ForgeConfig,
    s: ForgeSyncSettings,
  ): Promise<{ plan: SyncPlan; hash: string } | "unreadable" | "no-principals"> {
    try {
      const plane = deps.plane();
      const now = deps.now?.() ?? new Date();
      const ids = (await plane.listPrincipals("agent")).map((p) => p.id);
      const grants = ids.length
        ? await plane.accessGrants(ids)
        : { policyVersion: null, generatedAt: now.toISOString(), principals: [] };
      const state = await readForgeState(forge, s.org, deps.fetchImpl);
      // An empty answer from the plane is indistinguishable from a plane that lost its agents:
      // never read it as "remove everyone" while the derived teams still have members.
      if (grants.principals.length === 0 && state.teams.some((t) => ["agents", "agents-read"].includes(t.name.toLowerCase()) && t.members.length > 0)) {
        return "no-principals";
      }
      const plan = planForgeSync(grants, state, {
        system: "forge",
        sharedIdentity: s.sharedIdentity,
        protectedAccounts: s.protectedAccounts,
        now,
      });
      return { plan, hash: planHash(plan) };
    } catch (e) {
      // The message names a call and a status, never a body; the token is only ever in a header.
      log.warn("forge sync could not read its sources", { reason: e instanceof Error ? e.message : "unknown" });
      return "unreadable";
    }
  }


  return new Hono()
    .get("/forge/sync", async (c) => {
      const a = await authorise(c);
      if (a instanceof Response) return a;
      const out = await computePlan(a.forge, a.settings);
      return typeof out === "string" ? refusal(c, out) : c.json(out);
    })
    .post("/forge/sync", async (c) => {
      const a = await authorise(c);
      if (a instanceof Response) return a;
      let raw: unknown;
      try {
        raw = JSON.parse((await c.req.text()) || "{}");
      } catch {
        return c.json({ error: "bad-request", message: "Body must be JSON." }, 400);
      }
      const body = ConfirmBody.safeParse(raw);
      if (!body.success) return c.json({ error: "bad-request", message: "Body must be { confirm: <plan hash> }." }, 400);

      const current = await computePlan(a.forge, a.settings);
      if (typeof current === "string") return refusal(c, current);
      if (current.hash !== body.data.confirm) return fail(c, 409, "plan-changed", { hash: current.hash });
      if (current.plan.conflicts.length) return fail(c, 409, "conflicts", { conflicts: current.plan.conflicts });

      const audit = async (change: string, outcome: "ok" | "error") => {
        try {
          const h = await recordAudit(db, {
            tenantId: a.user.tenantId,
            userId: a.user.id,
            nodeId: "hub",
            stationKey: "forge-sync",
            verb: "forge.sync.change",
            params: { actor: a.user.id, system: "forge-sync", action: change },
          });
          await h.done(outcome);
        } catch {
          log.error("forge sync audit row could not be written", { outcome });
        }
      };
      try {
        const { applied } = await applyForgeSync(a.forge, current.plan, {
          org: a.settings.org,
          fetchImpl: deps.fetchImpl,
          onChange: audit,
        });
        return c.json({ applied, hash: current.hash });
      } catch (e) {
        if (e instanceof ForgeSyncApplyError) {
          return fail(c, 502, "apply-failed", { applied: e.applied, failed: e.failed, status: e.status });
        }
        log.error("forge sync apply failed unexpectedly");
        return fail(c, 502, "apply-failed", { applied: [], failed: "unknown", status: 0 });
      }
    });
}
