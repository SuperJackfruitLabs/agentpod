/**
 * What the organization plane says each principal may do in outside systems (treaty's
 * `listAccessGrants`, `GET /api/access/grants`, scope `access:read`), and the checks around it.
 *
 * The answer is held to the plane contract's response schema before anything reads it, and
 * checked against what was asked: one entry for each distinct principal, no others. A reader that
 * plans a fence from this answer must never act on a part of one, so a request over the
 * contract's 200 principals is split, and the parts are merged only when they carry the same
 * `policyVersion`. Anything else is refused; the caller (`client.ts`) throws.
 */
import { openApi, validateParameters, validateResponse, type Api, type Bundle } from "@superjackfruitlabs/treaty-contracts";
import { loadInstalledBundle } from "@superjackfruitlabs/treaty-contracts/node";

export type AccessVerb = "read" | "comment" | "propose" | "publish" | "admin";
export interface AccessGrant {
  system: string;
  resource: string;
  verbs: AccessVerb[];
  expiresAt: string | null;
  source: string;
}
export interface PrincipalAccess {
  principal: string;
  status: "active" | "suspended" | "unknown";
  /** The principal's own account in each outside system, by system name. */
  accounts: Record<string, string>;
  grants: AccessGrant[];
}
export interface AccessGrants {
  /** The workspace's policy version; null when it has none yet. */
  policyVersion: number | null;
  generatedAt: string;
  principals: PrincipalAccess[];
}

/** Principals the contract allows in one request. */
export const ACCESS_GRANTS_MAX_PRINCIPALS = 200;

const PLANE_API = "schemas/http/accounts/plane.v1.openapi.json";
const OPERATION = "listAccessGrants";

let loaded: { bundle: Bundle; api: Api } | undefined;
function contract(): { bundle: Bundle; api: Api } {
  if (!loaded) {
    const bundle = loadInstalledBundle();
    loaded = { bundle, api: openApi(bundle, PLANE_API) };
  }
  return loaded;
}

/** Why a request is refused before it is sent: the contract's reasons, or none. */
export function accessGrantsRequestErrors(principals: string[]): string[] {
  const c = contract();
  return validateParameters(c.bundle, c.api, OPERATION, { query: { principal: principals } }).errors;
}

/** The distinct principals, first occurrence first, split into requests the contract accepts. */
export function accessGrantsBatches(principals: string[]): string[][] {
  const distinct = [...new Set(principals)];
  const batches: string[][] = [];
  for (let i = 0; i < distinct.length; i += ACCESS_GRANTS_MAX_PRINCIPALS) {
    batches.push(distinct.slice(i, i + ACCESS_GRANTS_MAX_PRINCIPALS));
  }
  return batches;
}

/** The contract's response schema is what makes a value an answer. */
function isAccessGrants(body: unknown): body is AccessGrants {
  const c = contract();
  return validateResponse(c.bundle, c.api, OPERATION, 200, body).valid;
}

/** The answer when the contract describes it and it names exactly the principals asked; else null. */
export function parseAccessGrants(body: unknown, asked: string[]): AccessGrants | null {
  if (!isAccessGrants(body)) return null;
  const answer = body;
  const names = answer.principals.map((p) => p.principal);
  if (names.length !== asked.length || new Set(names).size !== names.length) return null;
  const want = new Set(asked);
  return names.every((n) => want.has(n)) ? answer : null;
}

/**
 * One answer from the parts of a split request, in the order asked, or null when the parts do not
 * share a `policyVersion`. Its `generatedAt` is the oldest part's: the whole is no fresher than that.
 */
export function mergeAccessGrants(parts: AccessGrants[]): AccessGrants | null {
  const first = parts[0];
  if (!first || parts.some((p) => p.policyVersion !== first.policyVersion)) return null;
  const generatedAt = parts.map((p) => p.generatedAt).reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a));
  return { policyVersion: first.policyVersion, generatedAt, principals: parts.flatMap((p) => p.principals) };
}
