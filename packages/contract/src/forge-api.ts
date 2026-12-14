import { z } from "zod";

/**
 * Forge API access: the hub mints (or is handed) a forge token, SEALS it to the node's stk broker,
 * and the node stores it. These are the frames that carry that out.
 *
 * The rule every schema here enforces: a credential never rides in a frame in the clear. The only
 * secret-bearing field is `sealed`, and it must be an stk handover envelope. Every object is
 * `.strict()` so a frame that grows a `token`, `secret` or `password` key is REJECTED rather than
 * silently stripped — stripping would hide the mistake that put it there.
 */

export const ForgeApiMode = z.enum(["minted", "app", "supplied"]);
export type ForgeApiMode = z.infer<typeof ForgeApiMode>;
export const ForgeApiProvider = z.enum(["forgejo", "gitea", "github", "bitbucket"]);
export type ForgeApiProvider = z.infer<typeof ForgeApiProvider>;
export const ForgeApiPreset = z.enum(["read", "issues", "pull-requests", "maintain", "none"]);
export type ForgeApiPreset = z.infer<typeof ForgeApiPreset>;
export const ForgeApiIsolation = z.enum(["separate-user", "same-user"]);
export type ForgeApiIsolation = z.infer<typeof ForgeApiIsolation>;

export const ForgeApiRule = z
  .object({
    allow: z.string().optional(),
    deny: z.string().optional(),
    when: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type ForgeApiRule = z.infer<typeof ForgeApiRule>;

/** The prefix of stk's frozen handover envelope (docs/handover-v1.md in supertoolkit). */
export const STK_HANDOVER_PREFIX = "stk-handover-v1:";
/**
 * The largest supplied/app sealed envelope the hub accepts, in characters (a PAT or an App key
 * sealed is a few KiB). The fleet CLI refuses a larger one BEFORE creating the grant; its Go
 * constant is held to this literal by a test, so keep it a plain number.
 */
export const FORGE_API_SEALED_MAX = 16384;

/**
 * Where a frame's credential lives. Absent or `station`: the station's own stk instance, named by
 * `stationId`. `node-broker`: the node's single broker, in the slot of `principal`; such a frame
 * names no station (a node broker is the node's, not a station's) and carries the principal.
 */
export const ForgeApiTarget = z.enum(["station", "node-broker"]);
export type ForgeApiTarget = z.infer<typeof ForgeApiTarget>;
/** A bare organization-plane principal id. */
export const ForgeApiPrincipal = z.string().regex(/^prn_[A-Za-z0-9_-]{1,64}$/);

const targetFields = { target: ForgeApiTarget.optional(), principal: ForgeApiPrincipal.optional() };

/**
 * A station frame names its station (and, where asked, its key) and no principal; a node-broker
 * frame names a principal (unless `principalOptional`) and no station.
 */
function checkTarget(stationKeys: string[], principalOptional = false) {
  return (v: Record<string, unknown>, ctx: z.RefinementCtx) => {
    const nodeBroker = v.target === "node-broker";
    for (const k of stationKeys) {
      if (nodeBroker && v[k] !== undefined) ctx.addIssue({ code: "custom", path: [k], message: `a node-broker frame names no ${k}` });
      if (!nodeBroker && v[k] === undefined) ctx.addIssue({ code: "custom", path: [k], message: `${k} is required` });
    }
    if (nodeBroker && !principalOptional && v.principal === undefined) {
      ctx.addIssue({ code: "custom", path: ["principal"], message: "a node-broker frame names its principal" });
    }
    if (!nodeBroker && v.principal !== undefined) {
      ctx.addIssue({ code: "custom", path: ["principal"], message: "only a node-broker frame names a principal" });
    }
  };
}

export const ForgeApiDeliverParams = z
  .object({
    stationId: z.string().min(1).optional(),
    stationKey: z.string().min(1).optional(),
    ...targetFields,
    grantId: z.string().min(1),
    provider: ForgeApiProvider,
    /** Base URL of the forge instance. */
    instance: z.string().min(1),
    mode: ForgeApiMode,
    serviceName: z.string().min(1),
    repositories: z.array(z.string()),
    preset: ForgeApiPreset,
    rules: z.array(ForgeApiRule),
    allowGraphql: z.boolean(),
    /** The token, sealed to the node's broker key. Never plaintext. */
    sealed: z
      .string()
      .refine((s) => s.startsWith(STK_HANDOVER_PREFIX) && s.length > STK_HANDOVER_PREFIX.length, {
        message: `sealed must be a ${STK_HANDOVER_PREFIX} envelope`,
      }),
    expectLogin: z.string().min(1),
  })
  .strict()
  .superRefine(checkTarget(["stationId", "stationKey"]));

export const ForgeApiPolicyParams = z
  .object({
    stationId: z.string().min(1),
    grantId: z.string().min(1),
    preset: ForgeApiPreset,
    rules: z.array(ForgeApiRule),
    allowGraphql: z.boolean(),
  })
  .strict();

export const ForgeApiVerifyParams = z
  .object({ stationId: z.string().min(1).optional(), ...targetFields, grantId: z.string().min(1), expectLogin: z.string().min(1) })
  .strict()
  .superRefine(checkTarget(["stationId"]));

export const ForgeApiRevokeParams = z
  .object({ stationId: z.string().min(1).optional(), ...targetFields, grantId: z.string().min(1) })
  .strict()
  .superRefine(checkTarget(["stationId"]));

/** A node-broker status asks about the node's broker as a whole: no station, no principal. */
export const ForgeApiStatusParams = z
  .object({ stationId: z.string().min(1).optional(), target: ForgeApiTarget.optional() })
  .strict()
  .superRefine(checkTarget(["stationId"], true));

// Results are deliberately NOT strict: hub and nodes deploy independently, and a newer node adding a
// field must not make a healthy reply unreadable. Params stay strict (no credential in a frame).
export const ForgeApiDeliverResult = z.object({
  ok: z.boolean(),
  isolation: ForgeApiIsolation,
  stored: z.boolean(),
  /**
   * The station's harness was already running when its stk environment changed, and a running
   * process keeps the environment it started with: it must be restarted to use the grant. The node
   * does not restart it itself (it cannot know the agent is not mid-turn). Older nodes omit it.
   */
  needsRestart: z.boolean().optional(),
  /** The systemd units whose environment file the node wrote for this station. Older nodes omit it. */
  wired: z.array(z.string()).optional(),
});
export const ForgeApiPolicyResult = z.object({ ok: z.boolean(), error: z.string().optional() });
/**
 * stk's `forge.api.verify` reason codes, exactly. The node puts one first in `reason` (optionally
 * followed by `: detail`). The result's `reason` stays a lenient string so a newer stk adding a code
 * does not make a reply unreadable; the hub maps by the first token and treats an unknown one as
 * inconclusive.
 */
export const ForgeApiVerifyReasons = [
  "unauthorized",
  "forbidden",
  "unreachable",
  "unexpected-response",
  "server-error",
  "redirect",
  "wrong-identity",
  "repository-missing",
  "unsupported",
] as const;
export type ForgeApiVerifyReason = (typeof ForgeApiVerifyReasons)[number];

/** The outcomes of the node's bypass check for one client. A newer node may add one: stay lenient. */
export const ForgeApiBypassOutcomes = ["honoured", "bypassed", "refused-ca", "untested", "failed"] as const;
export type ForgeApiBypassOutcome = (typeof ForgeApiBypassOutcomes)[number];

/**
 * What the node measured and what it wired, on a verify. `clients` are measured against a local
 * stand-in (stk's probe, then the station's harness client where a safe probe exists: otherwise
 * `untested`, never `honoured`); `paths` and `brokered` are the node's record of what it routed
 * through the station's broker. A node sets `ok: false` with a `reason` starting `bypassed:` when a
 * client bypassed the broker and `not-wired:` when no path of the harness is routed; neither is one
 * of stk's codes. The hub reads `bypassed:` as a failed verification (the grant becomes `failed`,
 * even if it was `verified`) and `not-wired:` as inconclusive (the state is kept; a first verify
 * stays `delivered`). `ok: true` with `brokered: false` never reaches `verified` (`delivered`,
 * reason `coverage-incomplete`); `brokered: true` with `measured: "partial"` verifies with a
 * coverage note. The hub stores only sanitised client/path names and fixed outcome words. Older
 * nodes omit the whole field and verify as before.
 *
 * The probe can take up to 45 s (plus up to 10 s for the harness's own probe): the hub's request
 * timeout for forge.api.verify must exceed that. A verify whose stk check already failed carries
 * no client rows (`clients: []`) because the probe is skipped.
 */
export const ForgeApiBypass = z.object({
  clients: z.array(z.object({ client: z.string(), outcome: z.string() })),
  harness: z.string().optional(),
  paths: z
    .array(
      z.object({
        path: z.string(),
        wired: z.boolean(),
        units: z.array(z.string()).optional(),
        reason: z.string().optional(),
      }),
    )
    .optional(),
  /**
   * "Wired AND measured clean", not wiring alone: true only when every path is wired, nothing
   * blocks the wiring, the probe itself ran, and no client row is `bypassed`, `failed` or
   * `refused-ca`. It proves nothing for clients nobody probed; `measured` says how much was seen.
   */
  brokered: z.boolean(),
  /**
   * `complete` only when every client row (stk's generic clients and the harness's own) is
   * `honoured`; `partial` when any is `untested`, refused, bypassed or failed, or no probe ran.
   * Older nodes omit it.
   */
  measured: z.enum(["complete", "partial"]).optional(),
  /** Why a path is not routed (a proxy variable the harness already sets); names only. */
  wiringBlocked: z.string().optional(),
});
export type ForgeApiBypass = z.infer<typeof ForgeApiBypass>;

export const ForgeApiVerifyResult = z
  .object({
    ok: z.boolean(),
    login: z.string().optional(),
    reason: z.string().optional(),
    isolation: ForgeApiIsolation,
    bypass: ForgeApiBypass.optional(),
  });
export const ForgeApiRevokeResult = z.object({
  removed: z.boolean(),
  /** See ForgeApiDeliverResult.needsRestart: a running harness still holds the revoked wiring. */
  needsRestart: z.boolean().optional(),
  /** What remains wired after the revoke. */
  wired: z.array(z.string()).optional(),
});
export const ForgeApiStatusResult = z
  .object({
    grants: z.array(
      z.object({ grantId: z.string(), present: z.boolean(), isolation: ForgeApiIsolation }),
    ),
    /** The station's stk handover PUBLIC key; the hub seals deliveries to it. Older nodes omit it. */
    publicKey: z.string().startsWith(STK_HANDOVER_PREFIX).optional(),
    /**
     * Answering a node-broker status: `target: "node-broker"`, and `registered: true` only when the
     * node's broker is registered as its node broker (then `publicKey` is that broker's key). The
     * hub mints per-principal tokens for a node only on both.
     */
    target: ForgeApiTarget.optional(),
    registered: z.boolean().optional(),
  });
