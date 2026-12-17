/**
 * The plan for now, from both sources: the organization plane's access grants and the forge's state.
 * The operator's route and the automatic sync both plan through here, so they refuse the same reads.
 *
 * Any failure to read either source is "unreadable" (logged with a call and a status, never a body or
 * the admin token). An empty principal list from the plane while `agents` or `agents-read` still has
 * members is "no-principals": an empty answer is indistinguishable from a plane that lost its agents,
 * and is never read as "remove everyone". A principal list as long as the plane's read cap
 * (`PRINCIPAL_LIST_CAP`) is "truncated": the plane may have left agents out, and planning from it
 * would remove them.
 */
import { PRINCIPAL_LIST_CAP, type OrgPlaneClient } from "../../auth/org-plane/client";
import { createLogger } from "../../utils/logger";
import type { FetchLike, ForgeConfig } from "../forge";
import { planHash } from "./hash";
import { planForgeSync, type SyncPlan } from "./plan";
import { readForgeState } from "./read";
import type { ForgeSyncSettings } from "./settings";

const log = createLogger("forge-sync");

export interface ForgeSyncSources {
  forge: ForgeConfig;
  settings: ForgeSyncSettings;
  plane: () => Pick<OrgPlaneClient, "listPrincipals" | "accessGrants">;
  fetchImpl?: FetchLike;
  now?: () => Date;
}

export type ComputedPlan = { plan: SyncPlan; hash: string } | "unreadable" | "no-principals" | "truncated";

export async function computeForgeSyncPlan(src: ForgeSyncSources): Promise<ComputedPlan> {
  try {
    const plane = src.plane();
    const now = src.now?.() ?? new Date();
    const ids = (await plane.listPrincipals("agent")).map((p) => p.id);
    if (ids.length >= PRINCIPAL_LIST_CAP) {
      log.warn("forge sync refused: the organization plane's principal list may be truncated", { listed: ids.length, cap: PRINCIPAL_LIST_CAP });
      return "truncated";
    }
    const grants = ids.length ? await plane.accessGrants(ids) : { policyVersion: null, generatedAt: now.toISOString(), principals: [] };
    const state = await readForgeState(src.forge, src.settings.org, src.fetchImpl);
    if (grants.principals.length === 0 && state.teams.some((t) => ["agents", "agents-read"].includes(t.name.toLowerCase()) && t.members.length > 0)) {
      return "no-principals";
    }
    const plan = planForgeSync(grants, state, {
      system: "forge",
      sharedIdentity: src.settings.sharedIdentity,
      protectedAccounts: src.settings.protectedAccounts,
      now,
    });
    return { plan, hash: planHash(plan) };
  } catch (e) {
    // The message names a call and a status, never a body; the token is only ever in a header.
    log.warn("forge sync could not read its sources", { reason: e instanceof Error ? e.message : "unknown" });
    return "unreadable";
  }
}
