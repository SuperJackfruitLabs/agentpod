/**
 * The automatic forge sync: each reconcile sweep applies the plan for the derived teams (`agents`,
 * `agents-read`, `agents-closed`) and the branch protections their repositories carry, without the
 * operator's `--confirm` (operator decision 2026-12-17, which narrows plan 4's "every apply waits
 * for the operator" to everything else).
 *
 * Gated by `FORGE_SYNC_AUTO` being exactly "1", with the sync settings and the forge admin
 * credential configured; anything else is "off" and nothing is read. It plans through the same
 * `computeForgeSyncPlan` and applies through the same `applyForgeSync` as the operator's route, and
 * applies only a plan with NO legacy-team action and NO conflict: a legacy team holding an agent, or a
 * protected account inside a derived team, holds the whole plan for the operator (`fleet forge sync
 * --apply --confirm <hash>`). A source that cannot be read, an empty principal list while the
 * derived teams have members, or no known workspace to audit under, applies nothing. Each change is
 * audited as `system:forge-sync-auto`, in the hub's home workspace, as the operator's apply audits
 * it.
 */
import { db as defaultDb, type DbExecutor } from "../../db/drizzle";
import { createLogger } from "../../utils/logger";
import { applyForgeSync, ForgeSyncApplyError } from "./apply";
import { forgeSyncAuditor } from "./audit";
import { computeForgeSyncPlan, type ForgeSyncSources } from "./compute";
import type { ForgeSyncSettings } from "./settings";

const log = createLogger("forge-sync-auto");

/** Who the automatic sync's audit rows name. */
export const AUTO_SYNC_ACTOR = "system:forge-sync-auto";

export interface AutoForgeSyncDeps extends Omit<ForgeSyncSources, "forge" | "settings"> {
  /** The hub's environment: `FORGE_SYNC_AUTO` is read from it on every sweep. */
  vars: Record<string, string | undefined>;
  forge: ForgeSyncSources["forge"] | null;
  settings: ForgeSyncSettings | null;
  /** The tenant audit rows go to (the hub's home workspace), or null while it is not known. */
  auditTenant: () => Promise<string | null>;
  db?: DbExecutor;
}

export type AutoForgeSyncReason = "off" | "no-change" | "legacy" | "conflicts" | "read-failed" | "applied" | "apply-failed";

export interface AutoForgeSyncResult {
  applied: boolean;
  reason: AutoForgeSyncReason;
  /** The plan's hash, once one was computed. */
  hash: string | null;
  /** The changes applied, when any were (on `apply-failed`, those before the refusal). */
  changes?: string[];
}

/** Is the automatic sync switched on? Only the exact value "1" (surrounding blanks ignored) is. */
export const autoForgeSyncEnabled = (vars: Record<string, string | undefined>): boolean => vars.FORGE_SYNC_AUTO?.trim() === "1";

/** The last plan held back for the operator, so a held plan is logged once, not every sweep. */
let lastHeld: string | null = null;

export async function autoForgeSync(deps: AutoForgeSyncDeps): Promise<AutoForgeSyncResult> {
  const { forge, settings } = deps;
  if (!autoForgeSyncEnabled(deps.vars) || !forge || !settings) return { applied: false, reason: "off", hash: null };

  const out = await computeForgeSyncPlan({ ...deps, forge, settings });
  if (typeof out === "string") return { applied: false, reason: "read-failed", hash: null };
  const { plan, hash } = out;

  const held = plan.legacy.length ? "legacy" : plan.conflicts.length ? "conflicts" : null;
  if (held) {
    if (lastHeld !== hash) {
      lastHeld = hash;
      log.warn("forge sync plan held for the operator", { reason: held, hash });
    }
    return { applied: false, reason: held, hash };
  }
  if (plan.teams.length === 0 && plan.protections.length === 0) return { applied: false, reason: "no-change", hash };

  const tenantId = await deps.auditTenant();
  if (!tenantId) {
    log.warn("forge sync not applied: the hub's home workspace is not known yet, so nothing could be audited", { hash });
    return { applied: false, reason: "read-failed", hash };
  }
  try {
    const { applied } = await applyForgeSync(forge, plan, {
      org: settings.org,
      fetchImpl: deps.fetchImpl,
      onChange: forgeSyncAuditor(deps.db ?? defaultDb, { tenantId, actor: AUTO_SYNC_ACTOR }),
    });
    log.info("forge sync applied", { hash, changes: applied.length });
    return { applied: true, reason: "applied", hash, changes: applied };
  } catch (e) {
    if (e instanceof ForgeSyncApplyError) {
      log.warn("forge sync stopped at a refused change", { hash, failed: e.failed, status: e.status });
      return { applied: false, reason: "apply-failed", hash, changes: e.applied };
    }
    log.error("forge sync apply failed unexpectedly", { hash });
    return { applied: false, reason: "apply-failed", hash, changes: [] };
  }
}
