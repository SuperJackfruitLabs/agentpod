/**
 * Every call the hub makes to the organization plane, in one place, authenticated with the
 * hub's own `svc_` credential (contract §3, §3.4, §3.4b, §3.5). A shape change at the plane is a
 * change here only.
 *
 * The credential is sent as `Authorization: Bearer <svc id>:<secret>` and appears nowhere else:
 * not in an error, not in a log line. A network failure or timeout is `OrgPlaneError(0,
 * "unreachable")`; the underlying error is dropped on purpose, because a fetch error can quote
 * its request.
 */
import {
  accessGrantsBatches,
  accessGrantsRequestErrors,
  mergeAccessGrants,
  parseAccessGrants,
  type AccessGrants,
} from "./access-grants";
import { orgPlane, type OrgPlaneConfig, type ServiceCredential } from "./config";

export type { AccessGrant, AccessGrants, AccessVerb, PrincipalAccess } from "./access-grants";

export class OrgPlaneError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`org plane answered ${status === 0 ? "nothing" : status} (${code})`);
    this.name = "OrgPlaneError";
  }
}

export interface PlaneGrant {
  mayDispatch: string[];
  mayGrantReach: boolean;
  scopes: string[];
}
export type PlaneKind = "human" | "agent" | "service";
/** Contract §3.5, `GET /api/principals/:id`. */
export interface PlanePrincipal {
  id: string;
  kind: PlaneKind;
  handle: string;
  displayName: string | null;
  organizationId: string | null;
  suspended: boolean;
  grant: PlaneGrant | null;
  /** A human's role in the plane's workspace (contract §3.5); absent for agents and services. */
  role?: "owner" | "admin" | "member";
}
export interface PlaneIdentity {
  principalId: string;
  kind: PlaneKind;
  suspended: boolean;
}
/** Contract §3.5, `GET /api/principals/:id/identities`. */
export interface PlaneLinkedIdentity {
  system: string;
  externalId: string;
}
export interface PlaneToken {
  accessToken: string;
  expiresIn: number;
}

/**
 * The most principals the plane's `GET /api/principals` answers (it caps the list; the hub reads it
 * unpaged). A list of this length may be truncated.
 */
export const PRINCIPAL_LIST_CAP = 500;

export interface OrgPlaneClient {
  /** Contract §3.4. `audience` is a string or an array of resources. */
  agentToken(principal: string, audience: string | string[]): Promise<PlaneToken>;
  /** The hub's own token for another product (contract §3.3). `sub` is the hub's service; no `act`. */
  serviceToken(audience: string | string[]): Promise<PlaneToken>;
  /** Contract §3.4b. The plane resolves the human from the identity; the hub never names a prn_. */
  assertionToken(identity: { system: string; externalId: string }, audience: string): Promise<PlaneToken>;
  createAgent(input: { handle: string; displayName: string }): Promise<{ id: string }>;
  putGrant(id: string, grant: PlaneGrant): Promise<void>;
  linkIdentity(id: string, system: string, externalId: string): Promise<void>;
  /** Null when the plane knows no such identity (404). */
  lookupIdentity(system: string, externalId: string): Promise<PlaneIdentity | null>;
  /** A principal's linked ids in one system; null when the plane knows no such principal (404). */
  identitiesOf(id: string, system: string): Promise<PlaneLinkedIdentity[] | null>;
  /** Null when the plane knows no such principal (404). */
  getPrincipal(id: string): Promise<PlanePrincipal | null>;
  /**
   * One unpaged read: the plane answers at most PRINCIPAL_LIST_CAP rows, so a list that long may be
   * truncated. A caller that acts on who is missing must refuse it.
   */
  listPrincipals(kind: PlaneKind): Promise<PlanePrincipal[]>;
  /**
   * What the plane says these principals may do in outside systems (`GET /api/access/grants`, scope
   * `access:read`). Asked 200 at a time and merged; the answer is held to the contract and to the
   * principals asked, and parts that disagree on `policyVersion` are an error, never a mix.
   */
  accessGrants(principals: string[]): Promise<AccessGrants>;
  suspend(id: string): Promise<void>;
  unsuspend(id: string): Promise<void>;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Answer = { status: number; json: unknown };

/** A field of a JSON body, or undefined when the body is not an object or lacks it. */
function field(json: unknown, key: string): unknown {
  return typeof json === "object" && json !== null && key in json ? Reflect.get(json, key) : undefined;
}

export function createOrgPlaneClient(o: {
  url: string;
  credential: ServiceCredential;
  fetch?: Fetch;
  timeoutMs?: number;
}): OrgPlaneClient {
  const doFetch: Fetch = o.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = o.timeoutMs ?? 5_000;
  const base = o.url.replace(/\/+$/, "");
  const authorization = `Bearer ${o.credential.id}:${o.credential.secret}`;
  const enc = encodeURIComponent;

  async function call(method: string, path: string, body?: unknown): Promise<Answer> {
    let res: Response;
    let text: string;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: {
          authorization,
          accept: "application/json",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch {
      // Deliberately not chained: the cause can quote the request, and the request carries the secret.
      throw new OrgPlaneError(0, "unreachable");
    }
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json };
  }

  /** The body of a 2xx answer, typed as the plane documents it (the plane is trusted; the fields
   *  this client reads itself are checked where it reads them). */
  function ok<T = unknown>(r: Answer, allowNotFound = false): T {
    if (r.status >= 200 && r.status < 300) return r.json as T;
    if (allowNotFound && r.status === 404) return null as T;
    const error = field(r.json, "error");
    throw new OrgPlaneError(r.status, typeof error === "string" ? error : "error");
  }

  function token(r: Answer): PlaneToken {
    const j = ok(r);
    const accessToken = field(j, "access_token");
    const expiresIn = field(j, "expires_in");
    if (typeof accessToken !== "string" || accessToken === "" || typeof expiresIn !== "number") {
      throw new OrgPlaneError(r.status, "malformed_response");
    }
    return { accessToken, expiresIn };
  }

  return {
    agentToken: async (principal, audience) => token(await call("POST", "/api/token/agent", { principal, audience })),
    serviceToken: async (audience) => token(await call("POST", "/api/token/service", { audience })),
    assertionToken: async (identity, audience) =>
      token(
        await call("POST", "/api/token/assertion", {
          identity: { system: identity.system, externalId: identity.externalId },
          audience,
        }),
      ),
    createAgent: async ({ handle, displayName }) => {
      const r = await call("POST", "/api/principals", { kind: "agent", handle, displayName });
      const id = field(ok(r), "id");
      if (typeof id !== "string" || id === "") throw new OrgPlaneError(r.status, "malformed_response");
      return { id };
    },
    putGrant: async (id, grant) =>
      void ok(
        await call("PUT", `/api/principals/${enc(id)}/grants`, {
          mayDispatch: grant.mayDispatch,
          mayGrantReach: grant.mayGrantReach,
          scopes: grant.scopes,
        }),
      ),
    linkIdentity: async (id, system, externalId) =>
      void ok(await call("PUT", `/api/principals/${enc(id)}/identities/${enc(system)}`, { externalId })),
    lookupIdentity: async (system, externalId) =>
      ok(await call("GET", `/api/identities/${enc(system)}/${enc(externalId)}`), true),
    identitiesOf: async (id, system) =>
      ok(await call("GET", `/api/principals/${enc(id)}/identities?system=${enc(system)}`), true),
    getPrincipal: async (id) => ok(await call("GET", `/api/principals/${enc(id)}`), true),
    listPrincipals: async (kind) => ok(await call("GET", `/api/principals?kind=${enc(kind)}`)) ?? [],
    accessGrants: async (principals) => {
      const batches = accessGrantsBatches(principals);
      if (batches.length === 0 || batches.some((b) => accessGrantsRequestErrors(b).length > 0)) {
        throw new OrgPlaneError(400, "invalid_request");
      }
      const parts: AccessGrants[] = [];
      for (const batch of batches) {
        const r = await call("GET", `/api/access/grants?${batch.map((p) => `principal=${enc(p)}`).join("&")}`);
        const part = parseAccessGrants(ok(r), batch);
        if (!part) throw new OrgPlaneError(r.status, "malformed_response");
        parts.push(part);
      }
      const merged = mergeAccessGrants(parts);
      if (!merged) throw new OrgPlaneError(200, "policy_version_changed");
      return merged;
    },
    suspend: async (id) => void ok(await call("POST", `/api/principals/${enc(id)}/suspend`)),
    unsuspend: async (id) => void ok(await call("POST", `/api/principals/${enc(id)}/unsuspend`)),
  };
}

let singleton: { plane: OrgPlaneConfig; client: OrgPlaneClient } | null = null;
let testOverride: OrgPlaneClient | null = null;

/** The client for the configured plane, rebuilt if the configured plane changes. */
export function orgPlaneClient(): OrgPlaneClient {
  if (testOverride) return testOverride;
  const plane = orgPlane();
  if (singleton?.plane !== plane) {
    singleton = { plane, client: createOrgPlaneClient({ url: plane.url, credential: plane.serviceCredential }) };
  }
  return singleton.client;
}

export function setOrgPlaneClientForTests(c: OrgPlaneClient | null): () => void {
  const previous = testOverride;
  testOverride = c;
  return () => {
    testOverride = previous;
  };
}
