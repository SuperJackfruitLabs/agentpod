/**
 * The bridge's roster, read and written where every other workspace record lives.
 *
 * This replaces `SUPERPIPELINE_BRIDGE_AGENTS` outright. The argument is in
 * `docs/superpowers/specs/2026-09-29-bridge-roster-in-the-database-design.md`; the short form is
 * that four agent identities with two credentials each are workspace data, not deployment
 * configuration, and everything comparable in AgentPod — station adoption, git identities, Matrix
 * credentials — is a tenant-scoped row a human creates in the console.
 *
 * **Two read surfaces, and the split is the point.**
 *
 * - `listBridgeAgents` is what a HUMAN sees. It answers `hasToken`, never the token. There is no
 *   parameter that makes it return one, so no route can be written that leaks one by accident.
 * - `readBridgeRoster` is what the BRIDGE sees. It decrypts, because the loop has to spend the
 *   credential, and it is the only function here that does.
 *
 * **`hubUserId` is derived, not stored.** `getStation` used to filter on `stations.userId`, so a
 * roster entry naming any other user failed every ACP call as "Station not found"; it is the
 * tenant now (W4), but the session is still the station adopter's. A field that can only ever hold one correct value is a field that can only ever be
 * wrong, so it is read from the station instead — which is also why `stationId` carries a
 * composite foreign key rather than a convention.
 */

import { createHash } from "node:crypto";

import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";

import { db } from "../../db/drizzle";
import { bridgeAgents, type BridgeAgentRow } from "../../db/schema/bridge";
import { stations } from "../../db/schema/stations";
import { createLogger } from "../../utils/logger";
import { superlibraryClient } from "../superlibrary";
import { decrypt, encrypt } from "../../utils/encryption";
import type { AcpSessionMode } from "@agentpod/contract";
import type {
  BridgeCredentialSource,
  BridgeCredentialSourceRequest,
} from "../../../../../packages/contract/src/bridge-credential";
import {
  BridgeRosterRefusal,
  deploymentSuperpipelineAudience,
  parseDeploymentCredentialSource,
} from "./credential-audience";
import { tenants } from "../../db/schema/tenants";
import { orgPlane } from "../../auth/org-plane/config";
import { createPlaneVerifier } from "../../auth/org-plane/verify";
import { orgPlaneClient, type PlanePrincipal } from "../../auth/org-plane/client";
import {
  createBridgePlaneCredential,
  missingBridgeScopes,
  planeClaimsRefusal,
  type BridgeCredentialRefusalReason,
  type BridgeCredentialSnapshot,
} from "./plane-credential";

import { bridgeLoopStatus, type BridgeLoopStatus } from "./loop-status";
import { loopKey } from "./reconcile";

const log = createLogger("bridge-roster");

/** One roster entry as a human sees it. Deliberately carries no credential. */
export interface BridgeAgentView {
  credentialSource?: BridgeCredentialSource | null;
  key: string;
  boardId: string;
  stationId: string;
  /** The station's display name, so a list does not read as a column of opaque ids. */
  stationName: string | null;
  /** Read from the station — the user its ACP sessions belong to. */
  hubUserId: string;
  mode: string;
  permissionWaitMs: number | null;
  maxConcurrency: number | null;
  profileKey: string | null;
  enabled: boolean;
  hasToken: boolean;
  hasMcpToken: boolean;
  /**
   * Whether the row keeps the claim token it held before it switched to a credential source, which
   * `fleet bridge restore-token` returns it to. Cleared by the first claim the source makes.
   */
  keepsPreviousToken: boolean;
  createdAt: Date;
  updatedAt: Date;
  /** What this hub's loop for the row is doing (`loop-status.ts`); absent when none runs here. */
  loop?: BridgeLoopStatus;
}

/** One roster entry as the bridge spends it. The only shape carrying plaintext. */
export interface BridgeAgentSecrets {
  tenantId?: string;
  credentialSource?: BridgeCredentialSource | null;
  key: string;
  boardId: string;
  stationId: string;
  hubUserId: string;
  mode: AcpSessionMode;
  permissionWaitMs: number | null;
  maxConcurrency: number | null;
  profileKey: string | null;
  token: string;
  mcpToken: string | null;
  /** A source row that still keeps its old claim token: its first successful claim forgets it. */
  keepsPreviousToken?: boolean;
  /**
   * What the reconciler compares to decide a running loop must be rebuilt.
   *
   * A fingerprint of the row's own fields rather than `updatedAt`, because a timestamp is the
   * wrong instrument for this: Drizzle hands back a JS `Date`, whose resolution is a millisecond,
   * and two edits inside one millisecond are indistinguishable by it — which a test caught. A
   * digest answers "is this the same configuration" exactly, and owes nothing to a clock.
   *
   * The ciphertexts are part of it, so rotating a credential restarts the loop that spends it.
   * Re-encrypting the SAME token also changes the digest, because the IV is random; restarting a
   * loop that did not need restarting costs one claim cycle and is the safe direction to err in.
   */
  revision: string;
  updatedAt: Date;
}

export interface CreateBridgeAgentInput {
  /** A full source, or `{ version: 1, kind: "station-plane" }` for the hub to derive one. */
  credentialSource?: BridgeCredentialSourceRequest | null;
  tenantId: string;
  key: string;
  boardId: string;
  stationId: string;
  token?: string;
  mcpToken?: string | null;
  mode?: string;
  permissionWaitMs?: number | null;
  maxConcurrency?: number | null;
  profileKey?: string | null;
  enabled?: boolean;
  createdBy?: string | null;
}

export interface UpdateBridgeAgentInput {
  /** A full source, or `{ version: 1, kind: "station-plane" }` for the hub to derive one. */
  credentialSource?: BridgeCredentialSourceRequest | null;
  boardId?: string;
  stationId?: string;
  token?: string;
  /** `null` clears it, which is how an agent loses its board tools without losing its row. */
  mcpToken?: string | null;
  mode?: string;
  permissionWaitMs?: number | null;
  maxConcurrency?: number | null;
  profileKey?: string | null;
  enabled?: boolean;
}

/**
 * Rows joined to their station, tenant-scoped.
 *
 * The join is an inner one and that is load-bearing: the composite foreign key already makes a
 * station in another tenant unreferencable, so a row with no station here would mean the
 * constraint had been dropped. Failing closed (the agent simply is not rostered) is the right
 * answer to that, and better than claiming work on a station nobody owns.
 */
function rowsFor(tenantId: string) {
  return db
    .select({
      agent: bridgeAgents,
      stationUserId: stations.userId,
      stationName: stations.displayName,
    })
    .from(bridgeAgents)
    .innerJoin(
      stations,
      and(
        eq(bridgeAgents.stationId, stations.id),
        eq(bridgeAgents.tenantId, stations.tenantId),
      ),
    )
    .where(eq(bridgeAgents.tenantId, tenantId))
    .orderBy(asc(bridgeAgents.key));
}

/** Every entry a human may see, enabled or not. No credentials. */
export async function listBridgeAgents(
  tenantId: string,
): Promise<BridgeAgentView[]> {
  const rows = await rowsFor(tenantId);
  return rows.map(({ agent, stationUserId, stationName }) => ({
    key: agent.key,
    boardId: agent.boardId,
    stationId: agent.stationId,
    stationName,
    hubUserId: stationUserId,
    mode: agent.mode,
    permissionWaitMs: agent.permissionWaitMs,
    maxConcurrency: agent.maxConcurrency,
    profileKey: agent.profileKey,
    enabled: agent.enabled,
    credentialSource: agent.credentialSource,
    hasToken: agent.tokenEncrypted.length > 0,
    hasMcpToken: Boolean(
      agent.mcpTokenEncrypted && agent.mcpTokenEncrypted.length > 0,
    ),
    keepsPreviousToken: Boolean(agent.previousTokenEncrypted),
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    ...withLoopStatus(tenantId, agent.key),
  }));
}

/** The row's loop status when this hub runs one for it, else nothing (so a list without the bridge is unchanged). */
function withLoopStatus(tenantId: string, key: string): { loop?: BridgeLoopStatus } {
  const loop = bridgeLoopStatus(loopKey({ tenantId, key }));
  return loop ? { loop } : {};
}

/**
 * Every ENABLED entry, with its credentials decrypted, for the bridge to run.
 *
 * A row whose credential will not decrypt is dropped rather than thrown on: one agent with a
 * credential encrypted under a since-changed `ENCRYPTION_KEY` must not stop the other three from
 * claiming. The omission is reported by the caller, which is the loop that can say whose it was.
 */
/**
 * Every tenant with at least one roster row. The bridge is one process serving every workspace on
 * the hub (workspace authority spec, step 4); until this it read only the bootstrap tenant's
 * roster, so a second workspace's agents were listed in its console and never ran.
 */
export async function bridgeRosterTenants(): Promise<string[]> {
  const rows = await db
    .selectDistinct({ tenantId: bridgeAgents.tenantId })
    .from(bridgeAgents)
    .orderBy(asc(bridgeAgents.tenantId));
  return rows.map((r) => r.tenantId);
}

/**
 * `readBridgeRoster` for every tenant, each read under its own tenant: every entry carries the
 * `tenantId` it was read in, and its station is joined inside that tenant only.
 */
export async function readEveryBridgeRoster(
  onUnreadable?: (key: string, reason: string) => void,
): Promise<BridgeAgentSecrets[]> {
  const out: BridgeAgentSecrets[] = [];
  for (const tenantId of await bridgeRosterTenants()) out.push(...(await readBridgeRoster(tenantId, onUnreadable)));
  return out;
}

/** `listBridgeAgents` for every tenant, each entry with the tenant it was read in. */
export async function listEveryBridgeAgent(): Promise<Array<BridgeAgentView & { tenantId: string }>> {
  const out: Array<BridgeAgentView & { tenantId: string }> = [];
  for (const tenantId of await bridgeRosterTenants())
    out.push(...(await listBridgeAgents(tenantId)).map((a) => ({ ...a, tenantId })));
  return out;
}

export async function readBridgeRoster(
  tenantId: string,
  onUnreadable?: (key: string, reason: string) => void,
): Promise<BridgeAgentSecrets[]> {
  const rows = await rowsFor(tenantId);
  const out: BridgeAgentSecrets[] = [];

  for (const { agent, stationUserId } of rows) {
    if (!agent.enabled) continue;
    try {
      out.push({
        key: agent.key,
        boardId: agent.boardId,
        stationId: agent.stationId,
        hubUserId: stationUserId,
        mode: agent.mode as AcpSessionMode,
        permissionWaitMs: agent.permissionWaitMs,
        maxConcurrency: agent.maxConcurrency,
        profileKey: agent.profileKey,
        tenantId: agent.tenantId,
        // A source naming another deployment's audience is unreadable here, not spent.
        credentialSource: agent.credentialSource
          ? parseDeploymentCredentialSource(agent.credentialSource)
          : null,
        token: agent.credentialSource
          ? ""
          : await decrypt(agent.tokenEncrypted),
        mcpToken: agent.mcpTokenEncrypted
          ? await decrypt(agent.mcpTokenEncrypted)
          : null,
        ...(agent.credentialSource && agent.previousTokenEncrypted
          ? { keepsPreviousToken: true }
          : {}),
        revision: revisionOf(agent),
        updatedAt: agent.updatedAt,
      });
    } catch (err) {
      onUnreadable?.(
        agent.key,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  return out;
}

/**
 * A digest of everything a running loop was built from.
 *
 * Deliberately over the CIPHERtexts, not the plaintexts: this runs on every reconcile tick, and
 * decrypting to fingerprint would spend a key operation per agent per tick for no added meaning.
 */
function revisionOf(agent: BridgeAgentRow): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        agent.boardId,
        agent.stationId,
        agent.mode,
        agent.permissionWaitMs,
        agent.maxConcurrency,
        agent.profileKey,
        agent.enabled,
        agent.tokenEncrypted,
        agent.mcpTokenEncrypted,
        agent.credentialSource,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
}

export async function createBridgeAgent(
  request: CreateBridgeAgentInput,
): Promise<void> {
  const credentialSource = await resolveCredentialSourceRequest(
    request.tenantId,
    request.stationId,
    request.credentialSource,
  );
  const input = { ...request, credentialSource };
  await validateCredentialInput(
    input.tenantId,
    input.stationId,
    input.credentialSource,
    input.token,
  );
  await db.insert(bridgeAgents).values({
    tenantId: input.tenantId,
    key: input.key,
    boardId: input.boardId,
    stationId: input.stationId,
    credentialSource: input.credentialSource ?? null,
    tokenEncrypted: input.credentialSource ? "" : await encrypt(input.token!),
    mcpTokenEncrypted: input.mcpToken ? await encrypt(input.mcpToken) : null,
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    permissionWaitMs: input.permissionWaitMs ?? null,
    maxConcurrency: input.maxConcurrency ?? null,
    profileKey: input.profileKey ?? null,
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    createdBy: input.createdBy ?? null,
  });
  void notifyRosterChanged(input.tenantId, input.stationId);
}

/** Superlibrary caches a roster for five minutes; a change clears it now. Never throws. */
export async function notifyRosterChanged(
  tenantId: string,
  stationId: string,
): Promise<void> {
  try {
    const lib = superlibraryClient();
    if (!lib) return;
    const [s] = await db
      .select({ principalId: stations.principalId })
      .from(stations)
      .where(and(eq(stations.id, stationId), eq(stations.tenantId, tenantId)))
      .limit(1);
    if (s?.principalId) await lib.invalidateRoster(s.principalId);
  } catch (err) {
    log.warn("roster change not sent to Superlibrary", {
      stationId,
      error: String(err),
    });
  }
}

async function stationOf(
  tenantId: string,
  key: string,
): Promise<string | null> {
  const [r] = await db
    .select({ stationId: bridgeAgents.stationId })
    .from(bridgeAgents)
    .where(and(eq(bridgeAgents.tenantId, tenantId), eq(bridgeAgents.key, key)))
    .limit(1);
  return r?.stationId ?? null;
}

/**
 * Change one entry. `updatedAt` always moves, including when a credential is rotated — that
 * timestamp is the entire signal the reconciler restarts a running loop on, so an edit that did
 * not move it would be an edit that never took effect.
 */
export async function updateBridgeAgent(
  tenantId: string,
  key: string,
  request: UpdateBridgeAgentInput,
): Promise<boolean> {
  const set: Record<string, unknown> = { updatedAt: new Date() };
  const before = await stationOf(tenantId, key);
  const [current] = await db
    .select()
    .from(bridgeAgents)
    .where(and(eq(bridgeAgents.tenantId, tenantId), eq(bridgeAgents.key, key)))
    .limit(1);
  if (!current) return false;
  const patch: Omit<UpdateBridgeAgentInput, "credentialSource"> & {
    credentialSource?: BridgeCredentialSource | null;
  } =
    request.credentialSource === undefined
      ? (request as Omit<UpdateBridgeAgentInput, "credentialSource">)
      : {
          ...request,
          credentialSource: await resolveCredentialSourceRequest(
            tenantId,
            request.stationId ?? current.stationId,
            request.credentialSource,
          ),
        };
  const source =
    patch.credentialSource !== undefined
      ? patch.credentialSource
      : current.credentialSource;
  if (source) {
    if (patch.token !== undefined) throw new BridgeRosterRefusal(STATION_PLANE_CLAIM_TOKEN);
    if (!(patch.enabled === false && Object.keys(patch).length === 1)) {
      await validateCredentialInput(
        tenantId,
        patch.stationId ?? current.stationId,
        source,
        undefined,
      );
    }
    // The claim token stops being spent; the run-only MCP token stays. It is the harness's, not
    // the bridge's: dropping it here was what left an upgraded agent with no board tools on
    // ordinary cards. A row switching from its token keeps that token's ciphertext aside, so the
    // switch can be undone with no new token until the source's first claim succeeds.
    if (!current.credentialSource && current.tokenEncrypted.length > 0)
      set.previousTokenEncrypted = current.tokenEncrypted;
    set.tokenEncrypted = "";
  } else if (current.credentialSource && !patch.token?.startsWith("spa_"))
    throw new BridgeRosterRefusal(
      "A legacy credential is required when removing exchange source",
    );
  if (patch.credentialSource !== undefined)
    set.credentialSource = patch.credentialSource;

  if (patch.boardId !== undefined) set.boardId = patch.boardId;
  if (patch.stationId !== undefined) set.stationId = patch.stationId;
  if (patch.mode !== undefined) set.mode = patch.mode;
  if (patch.permissionWaitMs !== undefined)
    set.permissionWaitMs = patch.permissionWaitMs;
  if (patch.maxConcurrency !== undefined)
    set.maxConcurrency = patch.maxConcurrency;
  if (patch.profileKey !== undefined) set.profileKey = patch.profileKey;
  if (patch.enabled !== undefined) set.enabled = patch.enabled;
  if (patch.token !== undefined) {
    set.tokenEncrypted = await encrypt(patch.token);
    // A new token supersedes the one kept aside.
    set.previousTokenEncrypted = null;
  }
  if (patch.mcpToken !== undefined) {
    set.mcpTokenEncrypted = patch.mcpToken
      ? await encrypt(patch.mcpToken)
      : null;
  }

  const done = await db
    .update(bridgeAgents)
    .set(set)
    .where(and(eq(bridgeAgents.tenantId, tenantId), eq(bridgeAgents.key, key)))
    .returning({ key: bridgeAgents.key });

  if (done.length > 0) {
    // A row moved to another station changes both stations' principals.
    for (const id of new Set([before, patch.stationId])) {
      if (id) void notifyRosterChanged(tenantId, id);
    }
  }
  return done.length > 0;
}

/**
 * A credential to READ the row's board with, for the bench doctor: the row's own claim token, or
 * for a source row the occupant's grant, exchanged when asked and verified, exactly as a board
 * request spends it. Nothing else is decrypted, and nothing is stored or logged. Undefined when
 * there is no such row.
 */
export async function boardReadCredential(
  tenantId: string,
  key: string,
): Promise<{ token: string } | { credential: () => Promise<string> } | undefined> {
  const [row] = await db
    .select({ tokenEncrypted: bridgeAgents.tokenEncrypted, credentialSource: bridgeAgents.credentialSource })
    .from(bridgeAgents)
    .where(and(eq(bridgeAgents.tenantId, tenantId), eq(bridgeAgents.key, key)))
    .limit(1);
  if (!row) return undefined;
  if (!row.credentialSource) return { token: await decrypt(row.tokenEncrypted) };
  const source = parseDeploymentCredentialSource(row.credentialSource);
  const cfg = orgPlane();
  const verifier = createPlaneVerifier({ issuer: cfg.issuer, jwksUrl: cfg.jwksUrl, audience: source.audience, product: "superpipeline" });
  return {
    credential: async () => {
      const issued = await orgPlaneClient().agentToken(source.principalId, source.audience);
      if (!(await verifier.verify(issued.accessToken))) throw new Error("the exchanged grant did not verify");
      return issued.accessToken;
    },
  };
}

/** Why a kept claim token could not be restored. */
export type RestoreTokenRefusal = "missing" | "no_source" | "none_kept";

/**
 * Undo a switch to a credential source: the row spends the claim token it held before again, and
 * the source is dropped. Needs no new token, and is possible only while the token is kept, that is
 * until the source's first successful claim. The ciphertext moves back as it is; nothing here
 * decrypts it.
 */
export async function restorePreviousToken(
  tenantId: string,
  key: string,
): Promise<{ ok: true } | { ok: false; reason: RestoreTokenRefusal }> {
  const [current] = await db
    .select()
    .from(bridgeAgents)
    .where(and(eq(bridgeAgents.tenantId, tenantId), eq(bridgeAgents.key, key)))
    .limit(1);
  if (!current) return { ok: false, reason: "missing" };
  if (!current.credentialSource) return { ok: false, reason: "no_source" };
  if (!current.previousTokenEncrypted) return { ok: false, reason: "none_kept" };
  const done = await db
    .update(bridgeAgents)
    .set({
      credentialSource: null,
      tokenEncrypted: current.previousTokenEncrypted,
      previousTokenEncrypted: null,
      updatedAt: new Date(),
    })
    // Only the row as read: a first claim that forgot the token in between wins.
    .where(
      and(
        eq(bridgeAgents.tenantId, tenantId),
        eq(bridgeAgents.key, key),
        isNotNull(bridgeAgents.previousTokenEncrypted),
      ),
    )
    .returning({ key: bridgeAgents.key });
  if (done.length === 0) return { ok: false, reason: "none_kept" };
  void notifyRosterChanged(tenantId, current.stationId);
  return { ok: true };
}

/**
 * The source's first claim succeeded: the kept claim token is no longer the way back. Only on a
 * row that still has a source, and without moving `updatedAt` or the revision, so the running loop
 * is not restarted for it.
 */
export async function forgetPreviousToken(tenantId: string, key: string): Promise<void> {
  await db
    .update(bridgeAgents)
    .set({ previousTokenEncrypted: null })
    .where(
      and(
        eq(bridgeAgents.tenantId, tenantId),
        eq(bridgeAgents.key, key),
        isNotNull(bridgeAgents.credentialSource),
      ),
    );
}

export async function deleteBridgeAgent(
  tenantId: string,
  key: string,
): Promise<boolean> {
  const before = await stationOf(tenantId, key);
  const done = await db
    .delete(bridgeAgents)
    .where(and(eq(bridgeAgents.tenantId, tenantId), eq(bridgeAgents.key, key)))
    .returning({ key: bridgeAgents.key });

  if (done.length > 0 && before) void notifyRosterChanged(tenantId, before);
  return done.length > 0;
}

/**
 * A source row stores no credential that can claim: the bridge exchanges the occupant's identity
 * for each board request instead. It may keep the one `run`-scoped token the HARNESS spends over
 * MCP (`mcpToken`), exactly as a token row does, so a dispatched agent reports for itself on an
 * ordinary card. That token cannot claim; SuperPipeline fences every verb it can call to the run
 * the caller holds and its lease epoch. Checkpoint work never hands it to a bench.
 */
const STATION_PLANE_CLAIM_TOKEN =
  "Station-plane credentials cannot store a claim token; only the run-scoped MCP token (--mcp-token) is kept";

async function validateCredentialInput(
  tenantId: string,
  stationId: string,
  raw: BridgeCredentialSource | null | undefined,
  token?: string,
) {
  if (!raw) {
    if (!token?.startsWith("spa_"))
      throw new BridgeRosterRefusal("A legacy agent credential is required");
    return;
  }
  const source = parseDeploymentCredentialSource(raw);
  if (token !== undefined) throw new BridgeRosterRefusal(STATION_PLANE_CLAIM_TOKEN);
  const [station] = await db
    .select()
    .from(stations)
    .where(and(eq(stations.id, stationId), eq(stations.tenantId, tenantId)))
    .limit(1);
  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  // Any harness: the source is the occupant's own plane identity, and nothing here depends on
  // what runs at the station. It was Salaam-only because Salaam durable work shipped it first;
  // Salaam execution authority (`services/salaam/authority.ts`) keeps its own Salaam rule.
  // Each refusal names the one condition that failed.
  if (!station)
    throw new BridgeRosterRefusal("Station-plane source: no such station in this workspace");
  if (!station.principalId)
    throw new BridgeRosterRefusal("Station-plane source: the station has no occupant");
  if (station.principalId !== source.principalId)
    throw new BridgeRosterRefusal(
      "Station-plane source: the principal is not this station's occupant",
    );
  if (tenant?.externalSource !== "org-plane")
    throw new BridgeRosterRefusal(
      "Station-plane source: this workspace is not mapped to the organization plane",
    );
  if (tenant.externalId !== source.organizationId)
    throw new BridgeRosterRefusal(
      "Station-plane source: the organization is not this workspace's",
    );
  // A fresh read, not the display cache: the exchange spends this principal as an agent.
  let principal: PlanePrincipal | null;
  try {
    principal = await orgPlaneClient().getPrincipal(source.principalId);
  } catch {
    throw new BridgeRosterRefusal(
      "Station-plane source: the organization plane could not be asked about the occupant; nothing was changed",
    );
  }
  if (!principal)
    throw new BridgeRosterRefusal(
      "Station-plane source: the occupant is not a principal at the organization plane",
    );
  if (principal.kind !== "agent")
    throw new BridgeRosterRefusal(
      `Station-plane source: the occupant is a ${principal.kind} principal, not an agent`,
    );
  if (principal.organizationId !== source.organizationId)
    throw new BridgeRosterRefusal(
      "Station-plane source: the occupant belongs to another organization",
    );
  if (principal.suspended)
    throw new BridgeRosterRefusal("Station-plane source: the occupant is suspended");
  await requireSpendableGrant(source);
}

/**
 * The station-plane source this hub would admit for a station: its occupant, the workspace's
 * organization and the hub's own SuperPipeline audience. A request that names none of them
 * (`{ version: 1, kind: "station-plane" }`) is filled in here, so `fleet bridge add` needs no
 * identifier the hub already knows. A full source passes through unchanged; the usual admission
 * checks then run on whichever it is. Refuses, naming the one missing fact, when one cannot be read.
 */
export async function resolveCredentialSourceRequest(
  tenantId: string,
  stationId: string,
  request: BridgeCredentialSourceRequest | null | undefined,
): Promise<BridgeCredentialSource | null | undefined> {
  if (!request || "principalId" in request) return request;
  const audience = deploymentSuperpipelineAudience();
  if (!audience)
    throw new BridgeRosterRefusal(
      "SUPERPIPELINE_BASE_URL is not an https origin, so this hub admits no station-plane credential source",
    );
  const [station] = await db
    .select({ principalId: stations.principalId })
    .from(stations)
    .where(and(eq(stations.id, stationId), eq(stations.tenantId, tenantId)))
    .limit(1);
  if (!station)
    throw new BridgeRosterRefusal("Station-plane source: no such station in this workspace");
  if (!station.principalId)
    throw new BridgeRosterRefusal("Station-plane source: the station has no occupant");
  const [tenant] = await db
    .select({ externalId: tenants.externalId, externalSource: tenants.externalSource })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  if (tenant?.externalSource !== "org-plane" || !tenant.externalId)
    throw new BridgeRosterRefusal(
      "Station-plane source: this workspace is not mapped to the organization plane",
    );
  return {
    version: 1,
    kind: "station-plane",
    principalId: station.principalId,
    organizationId: tenant.externalId,
    audience,
  };
}

/**
 * Whether a station's roster row could switch to station-plane sign-in now: the source the hub
 * would derive for it, and every admission check `fleet bridge set --credential-source
 * station-plane` runs, the trial exchange included. Writes nothing; the exchanged grant is
 * verified and dropped. The refusal is the operator sentence the switch itself would give.
 */
export async function checkStationPlaneSwitch(
  tenantId: string,
  stationId: string,
): Promise<{ ok: true; source: BridgeCredentialSource } | { ok: false; error: string }> {
  try {
    const source = await resolveCredentialSourceRequest(tenantId, stationId, {
      version: 1,
      kind: "station-plane",
    });
    if (!source) return { ok: false, error: "Station-plane source: none could be derived" };
    await validateCredentialInput(tenantId, stationId, source, undefined);
    return { ok: true, source };
  } catch (err) {
    if (err instanceof BridgeRosterRefusal) return { ok: false, error: err.message };
    throw err;
  }
}

/** One token row, and whether it would pass a switch to station-plane sign-in now. */
export interface StationPlaneSwitchCheck {
  key: string;
  boardId: string;
  stationId: string;
  enabled: boolean;
  wouldPass: boolean;
  /** Why it would not pass: the refusal the switch would give. */
  detail?: string;
}

/**
 * Every row in the workspace that still claims with a token, each checked as a switch to
 * station-plane sign-in would check it (`checkStationPlaneSwitch`). Read-only: the report to read
 * before `fleet bench stage add` switches a working board's agents.
 */
export async function stationPlaneSwitchReport(
  tenantId: string,
): Promise<StationPlaneSwitchCheck[]> {
  const rows = await db
    .select()
    .from(bridgeAgents)
    .where(and(eq(bridgeAgents.tenantId, tenantId), isNull(bridgeAgents.credentialSource)))
    .orderBy(asc(bridgeAgents.key));
  const out: StationPlaneSwitchCheck[] = [];
  for (const row of rows) {
    const check = await checkStationPlaneSwitch(tenantId, row.stationId);
    out.push({
      key: row.key,
      boardId: row.boardId,
      stationId: row.stationId,
      enabled: row.enabled,
      wouldPass: check.ok,
      ...(check.ok ? {} : { detail: check.error }),
    });
  }
  return out;
}

/** What an operator does about each refusal of a trial exchange. */
const GRANT_REFUSAL: Partial<Record<BridgeCredentialRefusalReason, string>> = {
  "claims.ent": "its grant is not entitled to superpipeline at the organization plane",
  "claims.kind": "the plane did not issue it as an agent",
  "claims.org": "the plane issued it for another organization",
  "claims.sub": "the plane issued it for another principal",
  "claims.unverified": "it did not verify against the organization plane's keys and this audience",
  "claims.expired": "it was already expired",
};

/** What one trial exchange for a source showed. Carries no token, only what was wrong with it. */
export type TrialGrant =
  | { ok: true }
  | { ok: false; exchanged: false }
  | { ok: false; exchanged: true; reason?: BridgeCredentialRefusalReason; missing: string[] };

/**
 * Exchange once, now, exactly as every board request will, and say whether the grant could be
 * spent. The grant is verified and dropped: never stored, never logged. Exported for the bench
 * doctor, which reports the same check without refusing anything.
 */
export async function trialAgentGrant(source: BridgeCredentialSource): Promise<TrialGrant> {
  const cfg = orgPlane();
  try {
    const issued = await orgPlaneClient().agentToken(source.principalId, source.audience);
    const checked = await createPlaneVerifier({ issuer: cfg.issuer, jwksUrl: cfg.jwksUrl, audience: source.audience, product: "superpipeline" })
      .check(issued.accessToken);
    const claims = checked.ok ? checked.claims : null;
    // A grant not entitled to SuperPipeline is refused by the verifier itself now; it is still
    // named as such to the operator, not as an unverifiable token.
    const reason = !checked.ok && checked.code === "product_not_enabled"
      ? "claims.ent"
      : planeClaimsRefusal(claims, { principalId: source.principalId, org: source.organizationId });
    const missing = claims ? missingBridgeScopes(claims) : [];
    if (!reason && missing.length === 0) return { ok: true };
    return { ok: false, exchanged: true, ...(reason ? { reason } : {}), missing };
  } catch {
    return { ok: false, exchanged: false };
  }
}

/**
 * Exchange once, now, exactly as every board request will, and refuse the row unless that grant
 * would be spent. Without it a row whose agent's grant lacks the `claim` scope is stored, and every
 * cycle after it is refused.
 */
async function requireSpendableGrant(source: BridgeCredentialSource): Promise<void> {
  const trial = await trialAgentGrant(source);
  if (trial.ok) return;
  if (!trial.exchanged)
    throw new BridgeRosterRefusal(
      "Station-plane source: the organization plane would not exchange a grant for the occupant at this audience; nothing was changed",
    );
  const { reason, missing } = trial;
  // Scopes first, and every one that is missing: `claim` and `run` are both SuperPipeline agent
  // scopes, and an operator fixing one should not find the other on the next attempt.
  if (missing.length > 0 && (reason === undefined || reason === "claims.scope"))
    throw new BridgeRosterRefusal(
      `Station-plane source: a trial exchange for the occupant was refused (claims.scope): its grant is missing the ${missing.map((s) => `\`${s}\``).join(" and ")} scope${missing.length > 1 ? "s" : ""}; add ${missing.length > 1 ? "them" : "it"} to the agent's grant scopes at the organization plane; nothing was changed`,
    );
  if (reason)
    throw new BridgeRosterRefusal(
      `Station-plane source: a trial exchange for the occupant was refused (${reason}): ${GRANT_REFUSAL[reason] ?? "the grant cannot be spent"}; nothing was changed`,
    );
}

/** No exchanged bearer is persisted. A new signed grant is acquired for each board request. */
export function bridgePlaneCredential(
  agent: BridgeAgentSecrets,
): () => Promise<string> {
  const source = parseDeploymentCredentialSource(agent.credentialSource);
  if (!agent.tenantId) throw new Error("Station credential has no tenant");
  const tenantId = agent.tenantId;
  const cfg = orgPlane();
  const verifier = createPlaneVerifier({
    issuer: cfg.issuer,
    jwksUrl: cfg.jwksUrl,
    audience: source.audience,
    product: "superpipeline",
  });
  async function snapshot(): Promise<BridgeCredentialSnapshot | null> {
    const [row] = await db
      .select({ agent: bridgeAgents, station: stations, tenant: tenants })
      .from(bridgeAgents)
      .innerJoin(
        stations,
        and(
          eq(bridgeAgents.stationId, stations.id),
          eq(bridgeAgents.tenantId, stations.tenantId),
        ),
      )
      .innerJoin(tenants, eq(tenants.id, bridgeAgents.tenantId))
      .where(
        and(
          eq(bridgeAgents.tenantId, tenantId),
          eq(bridgeAgents.key, agent.key),
        ),
      )
      .limit(1);
    if (!row || row.tenant.externalSource !== "org-plane") return null;
    return {
      revision: revisionOf(row.agent),
      principalId: row.station.principalId,
      org: row.tenant.externalId,
      owner: row.station.userId,
      enabled: row.agent.enabled,
    };
  }
  // Capture the organization from the exact initial row, and refuse any drift before/after exchange.
  return async () => {
    const initial = await snapshot();
    if (
      !initial ||
      initial.revision !== agent.revision ||
      initial.owner !== agent.hubUserId ||
      initial.principalId !== source.principalId ||
      initial.org !== source.organizationId
    )
      throw new Error("Bridge station binding changed");
    return createBridgePlaneCredential(source, initial, {
      snapshot,
      exchange: (principal, audience) =>
        orgPlaneClient().agentToken(principal, audience),
      verify: (token) => verifier.verify(token),
    })();
  };
}
