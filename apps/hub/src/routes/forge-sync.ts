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
import type { FetchLike, ForgeConfig } from "../services/forge";
import {
  applyForgeSync,
  computeForgeSyncPlan,
  forgeSyncAuditor,
  ForgeSyncApplyError,
  type ComputedPlan,
  type ForgeSyncSettings,
} from "../services/forge-sync";
import type { OrgPlaneClient } from "../auth/org-plane/client";
import { createLogger } from "../utils/logger";

const log = createLogger("forge-sync-route");

export { forgeSyncSettings, type ForgeSyncSettings } from "../services/forge-sync";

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
  "forge-sync-truncated":
    "The organization plane's principal list reached its read limit and may be truncated; refusing to plan from it.",
  "forge-sync-no-principals":
    "The organization plane lists no agents with grants while the derived teams have members; refusing to plan their removal.",
  "plan-changed": "The plan changed since it was checked; run the check again.",
  conflicts: "The plan has conflicts (protected accounts inside a derived team); resolve them first.",
  "apply-failed": "The forge refused a change; the run stopped there.",
};
const fail = (c: Context, status: 409 | 502 | 503, code: string, extra: Record<string, unknown> = {}) =>
  c.json({ error: code, message: MESSAGES[code] ?? code, ...extra }, status);

const refusal = (c: Context, r: "unreadable" | "no-principals" | "truncated") =>
  fail(c, 503, r === "no-principals" ? "forge-sync-no-principals" : r === "truncated" ? "forge-sync-truncated" : "forge-sync-unreadable");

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

  /** The plan for now, or why it could not be made (the same reads the automatic sync refuses). */
  const computePlan = (forge: ForgeConfig, settings: ForgeSyncSettings): Promise<ComputedPlan> =>
    computeForgeSyncPlan({ forge, settings, plane: deps.plane, fetchImpl: deps.fetchImpl, now: deps.now });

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

      const audit = forgeSyncAuditor(db, { tenantId: a.user.tenantId, actor: a.user.id });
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
