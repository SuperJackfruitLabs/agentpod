/**
 * The forge sync's hub settings: `FORGE_SYNC_ORG`, `FORGE_SYNC_SHARED_IDENTITY` and
 * `FORGE_SYNC_PROTECTED` (a comma list of accounts the sync never touches: include any human or bot
 * account in the org besides `Owners` members, which the plan never moves).
 */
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
