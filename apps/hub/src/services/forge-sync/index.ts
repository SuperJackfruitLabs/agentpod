/**
 * The public entry point of services/forge-sync: the names other modules import, and nothing else.
 * Every import from outside this folder goes through here; see docs/contributor/code-quality.md.
 */
export { expandForgeAccess, planForgeSync } from "./plan";
export type { ForgeState, SyncPlan } from "./plan";
export { readForgeRepos, readForgeState } from "./read";
export { applyForgeSync, ForgeSyncApplyError } from "./apply";
export { canonicalPlanJson, planHash } from "./hash";
export { forgeSyncSettings } from "./settings";
export type { ForgeSyncSettings } from "./settings";
export { computeForgeSyncPlan } from "./compute";
export type { ComputedPlan, ForgeSyncSources } from "./compute";
export { forgeSyncAuditor } from "./audit";
export { AUTO_SYNC_ACTOR, autoForgeSync, autoForgeSyncEnabled } from "./auto";
export type { AutoForgeSyncDeps, AutoForgeSyncReason, AutoForgeSyncResult } from "./auto";
