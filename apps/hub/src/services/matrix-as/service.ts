/**
 * The Matrix bridge, assembled.
 *
 * Everything the bridge does is inert until the homeserver's registration file
 * carries a `url` pointing here. That is deliberate: the whole of Phase B can be
 * deployed with no effect, and turning it on is one field and one restart —
 * which is also the off switch.
 *
 * Gated on `ENABLE_MATRIX_BRIDGE` being the **literal lowercase `"true"`**,
 * matching `ENABLE_SUPERPIPELINE_BRIDGE` and `ENFORCE_CONTROL_PAIR`. This codebase has
 * already learned that a looser boolean lets `=1` pass validation and start
 * nothing.
 */

import { and, eq, isNull } from "drizzle-orm";
import { db } from "../../db/drizzle";
import { stations } from "../../db/schema/stations";
import { matrixGateEvents, matrixRooms } from "../../db/schema/matrix";
import { matrixIdForPrincipal } from "../matrix";
import * as broker from "../broker";
import { createMatrixClient, type MatrixClient } from "../matrix";
import { withQuietNotes } from "./push-quiet";
import { provisionStation, provisionAll, provisionStationForAlias } from "./provision";
import { handleRoomMessage, retryPendingDecrypts } from "./inbound";
import type { InboundEvent } from "./inbound";
import { transcriberFor } from "../speech";
import { clearFleetDecision, gateDecisionKey } from "../push";
import { handleGateDecision, parseGateDecision, projectionForGate, resolveGateAtSuperpipeline, roomAgentUser, settleGateOutcome } from "../board-chat";
import { GATE_OUTCOME_TYPE } from "@superjackfruitlabs/treaty-matrix-events";
import { readBoardGate } from "../board-chat";
import { assertPrincipal, type AssertionSubject } from "../../auth/org-plane/assertion";
import { resolveMatrixId } from "../matrix";
import { boardRoomFor } from "../board-chat";
import {
  answerElicitationAtSuperpipeline,
  claimElicitationOutcome,
  handleElicitationAnswer,
  recordedQuestion,
} from "../board-chat";
import { handleQuestionAnswer } from "../board-chat";
import { handleDeliveryAnswer, settleDeliveryOutcome } from "../board-chat";
import { claimDeliveryOutcome, recordedDelivery } from "../board-chat";
import {
  answerAttentionAtSuperpipeline,
  overrideCheckAtSuperpipeline,
  pullBackAtSuperpipeline,
  updateDeliveryAtSuperpipeline,
} from "../board-chat";
import { handleCheckOverride } from "../board-chat";
import { recordedChecksCard } from "../board-chat";
import { handleGatePullBack } from "../board-chat";
import { handleAttentionAnswer, settleAttentionOutcome } from "../board-chat";
import { claimAttentionOutcome, recordedAttention, type WaitKey } from "../board-chat";
import { ATTENTION_OUTCOME_TYPE } from "@superjackfruitlabs/treaty-matrix-events";
import { clearAttentionDecision } from "../board-chat";
import { principalById, principalForUser, principalLabel } from "../../auth/org-plane/principals";
import { attachRoomToSession, forgetTurnTrigger, noteTurnTrigger } from "./outbound";
import { createSession, promptSession,
  answerPermission, cancelPermission, sessionIsBusy, whenIdle } from "../acp";
import { acpSessions } from "../../db/schema/acp";
import { expirePermissions, settleFromSessionEvent } from "./permission-answer";
import { notePermissionEvent, recordPermissionRequest } from "./permission-records";
import { PERMISSION_OUTCOME_TYPE } from "@superjackfruitlabs/treaty-matrix-events";
import { createLogger } from "../../utils/logger";
import { bridgeModeOnly } from "./bridge-agents";
import { createAgentCrypto, feedAgents, type AgentCrypto } from "./crypto";
import {
  createCryptoTransport,
  createDeviceProvisioner,
  createSigningKeyUploader,
} from "./crypto-transport";
import { withEncryption } from "./crypto-send";
import { createVoiceReplier } from "./voice-reply";
import { stationForRoom } from "./stations";
import { resolveSpeechFor } from "../speech";
import { synthesize } from "../speech";
import { callsForBridge, type Calls } from "./calls";
import { CALL_MEMBER_TYPE } from "./call-config";
import { forgetCallTurns, noteCallTurns } from "./call-turns";
import { createPowerLevelEnsurer } from "./call-power-levels";
import type { CallTurnReply } from "./outbound-state";

const log = createLogger("matrix-bridge");

/**
 * Who a Matrix sender is, and what kind of principal: the one source for the envelope's answers.
 * Linked through `principal_identities` only — the control that makes minting an assertion for
 * another principal safe to have at all.
 */
async function principalForMatrixId(mxid: string) {
  const identity = await resolveMatrixId(mxid);
  if (identity?.kind !== "principal") return null;
  const principal = await principalById(identity.principalId);
  return principal ? { id: principal.id, kind: principal.kind } : null;
}

/** The image types `avatar.ts` accepts, by extension. Anything else is declined there. */
function contentTypeFor(path: string): string {
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".gif")) return "image/gif";
  if (path.endsWith(".webp")) return "image/webp";
  return "application/octet-stream";
}

export interface MatrixBridgeConfig {
  enabled: boolean;
  homeserverUrl: string;
  domain: string;
  asToken: string;
  hsToken: string;
  /**
   * Where each agent's crypto store lives, or "" for a plaintext bridge.
   *
   * Opt-in rather than defaulted to a path, because a store that appears by
   * accident is worse than no store: agents would start advertising device
   * keys the deployment has no backup for, and the rooms they encrypt with
   * them cannot be un-encrypted afterwards.
   *
   * **Whatever this points at must be backed up.** Losing it loses every
   * agent's keys to every encrypted room they are in, unrecoverably, and the
   * nightly tuwunel backup does not cover it.
   */
  cryptoStoreDir: string;
}

/** What the deployment says. Read once, at boot, like every other switch here. */
/**
 * Who a room's live stream is for: the Matrix id of the person the station
 * belongs to.
 *
 * A turn's text is pushed to that person's own devices while it is being
 * written (see `live.ts`), so this answers "whose devices". `null` — a room
 * whose owner has no principal, or a principal with no Matrix identity mapped —
 * simply means no live view; the room still gets its message.
 *
 * Looked up once per attachment rather than per chunk: an agent can emit
 * hundreds of chunks in a turn.
 */
async function readerForRoom(roomId: string): Promise<string | null> {
  const [row] = await db
    .select({ userId: stations.userId })
    .from(matrixRooms)
    .innerJoin(stations, eq(stations.id, matrixRooms.stationId))
    .where(eq(matrixRooms.roomId, roomId));
  if (!row) return null;

  const principal = await principalForUser(row.userId);
  if (!principal) return null;

  return matrixIdForPrincipal(principal.id);
}

/**
 * The agent's name on the fleet Live Activity: its station's display name, as
 * the console shows it. Null for a room with no station, and the caller falls
 * back to the agent's localpart.
 */
async function agentNameForRoom(roomId: string): Promise<string | null> {
  const [row] = await db
    .select({ displayName: stations.displayName })
    .from(matrixRooms)
    .innerJoin(stations, eq(stations.id, matrixRooms.stationId))
    .where(eq(matrixRooms.roomId, roomId));
  return row?.displayName ?? null;
}

export function matrixBridgeConfig(env = process.env): MatrixBridgeConfig {
  return {
    // The literal lowercase "true" — see the note above.
    enabled: env.ENABLE_MATRIX_BRIDGE === "true",
    homeserverUrl: env.MATRIX_HOMESERVER_URL ?? "http://127.0.0.1:6167",
    domain: env.MATRIX_SERVER_NAME ?? "id.agentpod.dev",
    asToken: env.MATRIX_AS_TOKEN ?? "",
    hsToken: env.MATRIX_HS_TOKEN ?? "",
    cryptoStoreDir: env.MATRIX_CRYPTO_STORE_DIR ?? "",
  };
}

/**
 * What is missing before this bridge can work.
 *
 * Returned rather than thrown: a hub whose Matrix configuration is half-done
 * must still boot and serve its fleet. The warning is what an operator reads.
 */
export function matrixBridgeProblems(cfg: MatrixBridgeConfig): string[] {
  if (!cfg.enabled) return [];
  const missing: string[] = [];
  if (!cfg.asToken) missing.push("MATRIX_AS_TOKEN");
  if (!cfg.hsToken) missing.push("MATRIX_HS_TOKEN");
  return missing;
}

export interface MatrixBridge {
  client: MatrixClient;
  config: MatrixBridgeConfig;
  /** Everything provisioning needs, so boot and the API use the same deps. */
  provisionDeps: Parameters<typeof provisionAll>[0];
  /** Give a station its identity and room. Safe to call repeatedly. */
  provision(stationId: string): Promise<void>;
  /** Handle one event the homeserver pushed. */
  onEvent(event: {
    type: string;
    sender: string;
    room_id?: string;
    state_key?: string;
    content?: Record<string, unknown>;
  }): Promise<void>;
  /** Create the room behind an alias the homeserver asked about. */
  onProvisionAlias(alias: string): Promise<void>;
  /**
   * Take a decided gate out of contention in the room this hub put it in.
   *
   * The Matrix path posts this receipt itself when a decision arrives as an event. This is for
   * every other way a gate stops being pending — chiefly superpipeline's own web UI, which
   * resolves the gate there and tells this hub nothing, leaving a room card offering Approve and
   * Reject for a decision already made. `services/board-chat/gate-sweep.ts` is the caller.
   */
  settleGate(
    gateId: string,
    decision: string,
    decidedBy: string | null,
    chosen?: { id: string; label: string } | null,
    /** A held approval's release time, which the receipt names (charter 2026-11-09, an approval may wait). */
    heldUntil?: string | null,
  ): Promise<boolean>;
  /**
   * Close a delivery follow-up's room card when the board no longer owes it — a link recorded on
   * the web, the mode switched, the subject expired, the card archived. The gate sweep is the
   * caller. True only when THIS call claimed the receipt.
   */
  settleDelivery(gateId: string, opts?: { moved?: boolean }): Promise<boolean>;
  /**
   * Close a waiting card's room card when its wait ended elsewhere — resumed, archived or moved on
   * the board, or parked again under a new wait. The gate sweep is the caller. True only when THIS
   * call claimed the receipt.
   */
  settleAttention(key: WaitKey, opts?: { moved?: boolean }): Promise<boolean>;
  /**
   * Close a room card for a question that is over — answered on the board, or
   * retired by a newer question from the same agent.
   *
   * True only when THIS call claimed the outcome, so two sweeps leave one line.
   */
  settleElicitation(elicitationId: string, roomId: string): Promise<boolean>;
  /**
   * Expire every permission request projected into a station room whose 30 minutes are up: the
   * agent is answered `cancelled` and the card is closed (`expirePermissions`). The count expired.
   */
  expirePermissions(): Promise<number>;
  /**
   * Feed the encryption side-channels of one transaction to the agents it
   * concerns. Null when no crypto store is configured — a plaintext bridge
   * never calls it, and the route checks for exactly that.
   */
  onCryptoTransaction: ((tx: Parameters<typeof feedAgents>[1]) => Promise<void>) | null;
  /** Release native crypto machines before Bun tears down napi during shutdown. */
  close(): Promise<void>;
  /** superdial calls (`calls.ts`), or null when they are off. */
  calls: Calls | null;
}

/**
 * Build the bridge, or null when it is switched off.
 *
 * Null rather than a no-op object so the caller cannot accidentally mount routes
 * that would answer a homeserver this deployment never agreed to talk to.
 */
export function createMatrixBridge(cfg = matrixBridgeConfig()): MatrixBridge | null {
  if (!cfg.enabled) return null;

  const problems = matrixBridgeProblems(cfg);
  if (problems.length > 0) {
    log.warn("matrix bridge is enabled but not configured; it will not run", {
      missing: problems,
    });
    return null;
  }

  const client = createMatrixClient({
    homeserverUrl: cfg.homeserverUrl,
    asToken: cfg.asToken,
    domain: cfg.domain,
  });

  /**
   * Read a file from a station's workspace, through its node.
   *
   * Used for one thing — an agent's avatar — so it is deliberately small: a
   * short timeout, a size cap, and null for everything that is not a plain
   * successful read. The image lives on whichever machine the station does, and
   * that machine may be offline, busy, or simply not have the file.
   */
  const readWorkspaceFile = async (
    stationId: string,
    path: string
  ): Promise<{ bytes: Uint8Array; contentType: string } | null> => {
    const [station] = await db
      .select({ nodeId: stations.nodeId, stationKey: stations.stationKey })
      .from(stations)
      .where(eq(stations.id, stationId));
    if (!station) return null;

    const res = await broker.request(
      station.nodeId,
      "fs.read",
      { key: station.stationKey, path, maxBytes: 2 * 1024 * 1024 },
      { timeoutMs: 5_000 }
    );
    if (!res.ok) return null;

    const data = res.data as { content?: string; encoding?: string; truncated?: boolean };
    // A truncated image is a corrupt image. Better no face than a broken one.
    if (!data?.content || data.encoding !== "base64" || data.truncated) return null;

    return {
      bytes: Uint8Array.from(Buffer.from(data.content, "base64")),
      contentType: contentTypeFor(path),
    };
  };

  /**
   * The persona a Salaam host pinned, read live through its node (item 9). Never cached — an
   * observation is a claim about a machine that may have changed — and null for every other
   * harness and for anything that is not `{digest, text}` strings. Throws when the node cannot
   * answer, which is not the same as having no persona.
   */
  const readPersona = async (
    stationId: string
  ): Promise<{ digest: string; text: string } | null> => {
    const [station] = await db
      .select({ nodeId: stations.nodeId, stationKey: stations.stationKey, harness: stations.harness })
      .from(stations)
      .where(eq(stations.id, stationId));
    if (!station || station.harness !== "salaam") return null;
    const res = await broker.request(
      station.nodeId,
      "config.observe",
      { stationKey: station.stationKey, settings: ["salaam.persona"] },
      { timeoutMs: 5_000 }
    );
    // A node that cannot answer yet (it dialled in seconds ago) is not a node with no persona:
    // throwing lets provisioning keep the station due for a refresh instead of recording the
    // fallback as the answer (staging, hub 34aac256).
    if (!res.ok) throw new Error(res.error ?? "the node could not read the persona");
    const value = (res.data as { values?: Array<{ settingId?: string; observed?: unknown }> } | undefined)
      ?.values?.find((v) => v.settingId === "salaam.persona")?.observed as
      | { digest?: unknown; text?: unknown }
      | undefined;
    return typeof value?.digest === "string" && typeof value?.text === "string"
      ? { digest: value.digest, text: value.text }
      : null;
  };

  /**
   * The crypto, or null for a plaintext bridge.
   *
   * Built once here rather than per transaction: an `OlmMachine` generates
   * keys and opens a store on construction, and rebuilding one per
   * transaction would rotate every agent's device on every message.
   *
   * `isOurs` is the namespace the registration claims. Anyone else in a
   * transaction — a human, an agent on another server — is described *to* our
   * machines but never has one of their own, because we hold no keys for
   * them and could not act as them if we did.
   */
  const crypto: AgentCrypto | null = cfg.cryptoStoreDir
    ? (() => {
        // One provisioner, shared by everything that has to name a device:
        // it caches per agent, so the login happens once rather than once
        // per request that mentions them.
        const deviceIdFor = createDeviceProvisioner({
          homeserverUrl: cfg.homeserverUrl,
          asToken: cfg.asToken,
          storeDir: cfg.cryptoStoreDir,
        });
        const wire = {
          homeserverUrl: cfg.homeserverUrl,
          asToken: cfg.asToken,
          deviceIdFor,
        };
        return createAgentCrypto({
          storeDir: cfg.cryptoStoreDir,
          domain: cfg.domain,
          send: createCryptoTransport(wire),
          deviceIdFor,
          uploadSigningKeys: createSigningKeyUploader(wire),
          /**
           * Say what each encrypted send did about keys.
           *
           * A send to a single recipient is a message only its author can read, and a
           * send that shared no keys into a room that has never had them is the state
           * agentpod#604 could not distinguish from a healthy one. Both are warned;
           * the ordinary case is debug, so a working fleet stays quiet.
           */
          onShare: (r) => {
            const ctx = {
              roomId: r.roomId,
              recipients: r.recipients,
              claimedSessions: r.claimedSessions,
              shares: r.shares,
              staleIdentities: r.staleIdentities,
            };
            // A stale identity that had to be re-queried is worth a line even when the
            // retry worked: it is the fingerprint of agentpod#604, and seeing it stop
            // is how we know the propagation fix took.
            if (r.staleIdentities.length > 0) {
              log.warn("re-queried a stale device identity before sharing room keys", ctx);
            } else if (r.recipients <= 1) {
              log.warn("encrypted to a single recipient — nobody else can read this", ctx);
            } else if (r.shares === 0) {
              log.debug("no room keys shared; recipients are believed to hold them already", ctx);
            } else {
              log.debug("room keys shared", ctx);
            }
          },
        });
      })()
    : null;

  if (crypto) {
    log.info("matrix bridge crypto is on", { storeDir: cfg.cryptoStoreDir });
  }

  /**
   * The client every agent speaks through.
   *
   * Wrapped once, here, so nothing downstream has to remember to encrypt.
   * `outbound.ts`, the gate sweeper, the mission runner and everything else
   * keep calling `sendText` — the difference is decided by the room, not by
   * the caller, which is the only arrangement where a new send site cannot
   * accidentally ship plaintext into an encrypted room.
   *
   * `withQuietNotes` is outermost: it has to see a turn record as
   * `dev.agentpod.turn.v1`, before encryption turns it into
   * `m.room.encrypted`, to tell the push gateway that event must not reach a
   * phone (`push-quiet.ts`).
   */
  const speakingClient = withQuietNotes(
    crypto
      ? withEncryption(client, crypto, {
          homeserverUrl: cfg.homeserverUrl,
          asToken: cfg.asToken,
        })
      : client
  );


  /**
   * Who this hub may speak as in a room.
   *
   * A board room first: it is spoken by an identity the hub owns outright and has no
   * station, so `roomAgentUser` answers null for it. Everything that talks back into
   * a room — a receipt, "that was already decided" — went through that lookup, so in
   * a board room it said nothing at all.
   */
  const roomSpeakerFor = async (roomId: string, domain: string): Promise<string | null> => {
    const board = await boardRoomFor(roomId);
    return board?.speakerMxid ?? (await roomAgentUser(roomId, domain));
  };

  const calls = callsForBridge(cfg);
  const ensurePowerLevels = createPowerLevelEnsurer({ homeserverUrl: cfg.homeserverUrl, asToken: cfg.asToken });
  const provisionDeps = {
    domain: cfg.domain,
    client,
    readWorkspaceFile,
    readPersona,
    // Only with calls on: off, a new room's power levels are what they always were.
    ...(calls
      ? { ensureCallPowerLevels: (asUserId: string, roomId: string) => ensurePowerLevels(asUserId, roomId) }
      : {}),
  };

  /**
   * Answering a gate, wired only when a board is configured.
   *
   * `SUPERPIPELINE_BASE_URL` absent means no board, which means no gate could have
   * been projected in the first place — so leaving this undefined is the
   * honest state rather than a half-built path that fails at the last step.
   */
  const superpipelineBaseUrl = (process.env.SUPERPIPELINE_BASE_URL ?? "").trim();
  const gates = superpipelineBaseUrl
    ? {
        handle: async (
          event: { sender: string; content: Record<string, unknown> },
          roomId: string
        ) => {
          const result = await handleGateDecision(event, roomId, {
            // The subject comes from here and from nowhere else. This is the
            // control that makes minting an assertion for another principal
            // safe to have at all — see `mintPrincipalAssertion`.
            principalForMatrixId: async (mxid: string) => {
              const identity = await resolveMatrixId(mxid);
              if (identity?.kind !== "principal") return null;
              // The KIND of principal, not just its id: a gate is a human's answer,
              // and an agent is linked here exactly as a person is (agentpod#608).
              const principal = await principalById(identity.principalId);
              return principal ? { id: principal.id, kind: principal.kind } : null;
            },
            projectionFor: projectionForGate,
            resolveGate: (input) =>
              resolveGateAtSuperpipeline(input, {
                baseUrl: superpipelineBaseUrl,
                /**
                 * Named for the plane that will verify it.
                 *
                 * superpipeline checks `aud` against its own origin, and an
                 * assertion with no audience carries the hub's URL — the issuer,
                 * which is not an audience check at all. A human's approval
                 * travelled the whole way and came back `HTTP_401` for exactly
                 * this.
                 */
                mint: (subject) => assertPrincipal({ ...subject, audience: superpipelineBaseUrl }),
              }),
            /**
             * The structured half of a receipt, spoken by whoever owns the room —
             * the board's speaker in a board room, the agent in a station room.
             */
            sendOutcome: async (roomId: string, content: Record<string, unknown>) => {
              const speaker = await roomSpeakerFor(roomId, cfg.domain);
              return speaker
                ? speakingClient.sendCustomEvent(speaker, roomId, GATE_OUTCOME_TYPE, content)
                : null;
            },
            displayNameFor: (principalId: string) => principalLabel(principalId),
            /**
             * Claim the receipt before it is posted. `where outcome_posted_at is null`
             * makes the claim the write, so two decisions racing leave one line.
             */
            markOutcomePosted: async (gateId: string) => {
              const claimed = await db
                .update(matrixGateEvents)
                .set({ outcomePostedAt: new Date() })
                .where(
                  and(
                    eq(matrixGateEvents.gateId, gateId),
                    isNull(matrixGateEvents.outcomePostedAt),
                  ),
                )
                .returning({ gateId: matrixGateEvents.gateId });
              return claimed.length > 0;
            },
            reply: async (roomId: string, body: string) => {
              const speaker = await roomSpeakerFor(roomId, cfg.domain);
              return speaker ? speakingClient.sendText(speaker, roomId, body) : null;
            },
            // A quorum gate: whether an accepted approval passed it is the board's to say.
            readGate: (boardId: string, gateId: string) => readBoardGate(boardId, gateId),
          });
          // Answered: off the fleet Live Activity at once. A gate answered on the
          // board instead leaves with the next sweep (`fleet-gates.ts`).
          if (result.status === "resolved") {
            const gateId = parseGateDecision(event.content)?.gateId;
            if (gateId) clearFleetDecision(gateDecisionKey(gateId));
          }
          return result;
        },
      }
    : undefined;

  /**
   * Answering an agent's question, wired on exactly the same condition as gates.
   *
   * Without a board there is no question to answer, so leaving this undefined is the
   * honest state rather than a half-built path that fails at the last step.
   *
   * The subject comes from `principalForMatrixId` and nowhere else — the same control
   * that makes minting an assertion for another principal safe to have at all. Unlike
   * a gate, the kind is not narrowed here: the board itself refuses the ASKING agent
   * by identity, so the one rule that matters is enforced where it cannot be bypassed
   * by a surface that forgot it.
   */
  const elicitations = superpipelineBaseUrl
    ? {
        handle: async (event: { sender: string; body: string }, roomId: string) =>
          handleElicitationAnswer(event, roomId, {
            principalForMatrixId: async (mxid: string) => {
              const identity = await resolveMatrixId(mxid);
              if (identity?.kind !== "principal") return null;
              const principal = await principalById(identity.principalId);
              return principal ? { id: principal.id, kind: principal.kind } : null;
            },
            answer: (input) =>
              answerElicitationAtSuperpipeline(input, {
                baseUrl: superpipelineBaseUrl,
                // Named for the plane that will verify it, for the reason the gate
                // path spells out: an assertion with no audience carries the hub's
                // own URL, which is not an audience check at all.
                mint: (subject) => assertPrincipal({ ...subject, audience: superpipelineBaseUrl }),
              }),
            reply: async (room: string, body: string) => {
              const speaker = await roomSpeakerFor(room, cfg.domain);
              return speaker ? speakingClient.sendText(speaker, room, body) : null;
            },
            claimOutcome: claimElicitationOutcome,
          }),
      }
    : undefined;

  const replyInRoom = async (room: string, body: string) => {
    const speaker = await roomSpeakerFor(room, cfg.domain);
    return speaker ? speakingClient.sendText(speaker, room, body) : null;
  };
  /** A follow-up's structured receipt: the gate's own outcome event, spoken by the room's speaker. */
  const sendOutcomeInRoom = async (room: string, content: Record<string, unknown>) => {
    const speaker = await roomSpeakerFor(room, cfg.domain);
    return speaker ? speakingClient.sendCustomEvent(speaker, room, GATE_OUTCOME_TYPE, content) : null;
  };
  /** An assertion for the person, named for the plane that will verify it (see the gate path). */
  const mintForBoard = (subject: AssertionSubject) =>
    assertPrincipal({ ...subject, audience: superpipelineBaseUrl });

  /**
   * A structured answer to a question (question.answer.v2), wired on the same condition as the
   * typed one. The kind is not narrowed, as for a typed reply: the board refuses the asking agent.
   */
  const questions = superpipelineBaseUrl
    ? {
        handle: async (event: { sender: string; content: Record<string, unknown> }, roomId: string) =>
          handleQuestionAnswer(event, roomId, {
            principalForMatrixId,
            recordedQuestion,
            answer: (input) => answerElicitationAtSuperpipeline(input, { baseUrl: superpipelineBaseUrl, mint: mintForBoard }),
            reply: replyInRoom,
            claimOutcome: claimElicitationOutcome,
          }),
      }
    : undefined;

  /**
   * An answer to a delivery follow-up (delivery.answer.v2): the live link, or a switch to
   * automatic delivery, carried to the board's delivery route as the person who answered.
   */
  const deliveries = superpipelineBaseUrl
    ? {
        handle: async (event: { sender: string; content: Record<string, unknown> }, roomId: string) =>
          handleDeliveryAnswer(event, roomId, {
            principalForMatrixId,
            recordedDelivery,
            updateDelivery: (input) => updateDeliveryAtSuperpipeline(input, { baseUrl: superpipelineBaseUrl, mint: mintForBoard }),
            reply: replyInRoom,
            claimOutcome: claimDeliveryOutcome,
            displayNameFor: (principalId: string) => principalLabel(principalId),
            sendOutcome: sendOutcomeInRoom,
          }),
      }
    : undefined;

  /** A waiting card's structured receipt, spoken by the room's speaker. */
  const sendAttentionOutcome = async (room: string, content: Record<string, unknown>) => {
    const speaker = await roomSpeakerFor(room, cfg.domain);
    return speaker ? speakingClient.sendCustomEvent(speaker, room, ATTENTION_OUTCOME_TYPE, content) : null;
  };

  /**
   * An answer to a waiting card (attention.answer.v2): a resume here or at an earlier stage, or an
   * archive, carried to the board as the person who answered with the wait they were shown.
   */
  const attention = superpipelineBaseUrl
    ? {
        handle: async (event: { sender: string; content: Record<string, unknown> }, roomId: string) =>
          handleAttentionAnswer(event, roomId, {
            principalForMatrixId,
            recordedAttention,
            answer: (input) => answerAttentionAtSuperpipeline(input, { baseUrl: superpipelineBaseUrl, mint: mintForBoard }),
            reply: replyInRoom,
            claimOutcome: claimAttentionOutcome,
            displayNameFor: (principalId: string) => principalLabel(principalId),
            sendOutcome: sendAttentionOutcome,
            onClosed: clearAttentionDecision,
          }),
      }
    : undefined;

  /**
   * A held approval pulled back from chat (gate.pull_back.v2, charter 2026-11-09: an approval may
   * wait for its release time §4): carried to the board as the person who sent it. Success says
   * nothing here; the board's `decision.pulled_back` push replies to the gate's card.
   */
  const pullBacks = superpipelineBaseUrl
    ? {
        handle: async (event: { sender: string; content: Record<string, unknown> }, roomId: string) =>
          handleGatePullBack(event, roomId, {
            principalForMatrixId,
            recordedGate: async (gateId: string) => {
              const p = await projectionForGate(gateId);
              return p
                ? { tenantId: p.tenantId, boardId: p.boardId, roomId: p.roomId, eventId: p.eventId, proseEventId: p.proseEventId }
                : null;
            },
            pullBack: (input) => pullBackAtSuperpipeline(input, { baseUrl: superpipelineBaseUrl, mint: mintForBoard }),
            reply: replyInRoom,
          }),
      }
    : undefined;

  /**
   * A machine check overridden from chat (check.override.v2, charter 2026-11-09: a gate may be decided
   * by checks §5): carried to the board as the person who sent it. Success says nothing here; the
   * board's `check.overridden` push says it in the room.
   */
  const checkOverrides = superpipelineBaseUrl
    ? {
        handle: async (event: { sender: string; content: Record<string, unknown> }, roomId: string) =>
          handleCheckOverride(event, roomId, {
            principalForMatrixId,
            recordedChecksCard,
            override: (input) => overrideCheckAtSuperpipeline(input, { baseUrl: superpipelineBaseUrl, mint: mintForBoard }),
            reply: replyInRoom,
          }),
      }
    : undefined;

  /**
   * An agent's reply, spoken (`voice-reply.ts`): after a turn ends with text,
   * when the station's speech settings say so — the console's station and
   * hub settings, then SPEECH_* env. Bridge-mode stations only; runs after
   * the text is in the room and posts nothing when speech fails.
   */
  const voiceReplier = createVoiceReplier({
    stationFor: stationForRoom,
    resolveSpeech: resolveSpeechFor,
    synthesize: (endpoint, request) => synthesize(endpoint, request),
    // The encrypting client: it knows which rooms are encrypted, and it
    // encrypts the voice message event itself as it does every other.
    client: speakingClient,
    log: createLogger("matrix-voice-reply"),
  });

  const inboundDeps = {
    domain: cfg.domain,
    // Absent for a plaintext bridge, which is the default. The
    // handler then treats an encrypted event as nothing to act on
    // rather than pretending to read it.
    decrypt: crypto
      ? async (roomId: string, asUserId: string, event: InboundEvent) =>
          await crypto.decrypt(asUserId, roomId, event)
      : undefined,
    gates,
    elicitations,
    questions,
    deliveries,
    attention,
    pullBacks,
    checkOverrides,
    client: speakingClient,
    // Voice notes to text, looked up per voice note for the room's station:
    // its own setting, then the hub's (both in the console), then the
    // TRANSCRIBE_* env. None, and a voice note is named to the agent.
    transcriberFor: (stationId: string) => transcriberFor(stationId),
    acp: {
      createSession: async (input: { stationId: string; tenantId: string; userId: string; mode: string }) => {
        const session = await createSession({
          stationId: input.stationId,
          tenantId: input.tenantId,
          userId: input.userId,
          mode: input.mode as never,
        });
        return { id: session.id };
      },
      promptSession,
      answerPermission,
      // The room queue's two questions: is a turn running, and when is it
      // over. Without them a mid-turn message is refused, not held.
      isBusy: sessionIsBusy,
      whenIdle: (sessionId: string) => whenIdle(sessionId),
    },
    // The joint between inbound and outbound. Without it a session is created,
    // prompted, and answers into a stream nobody is listening to — which is
    // exactly what happened the first time this ran against the real fleet.
    attach: (sessionId: string, roomId: string, agentUser: string) =>
      attachRoomToSession(sessionId, roomId, agentUser, {
        // `speakingClient`, not `client`. This is the path an agent's answers
        // travel, and it was the one still sending them in the clear: the
        // first encrypted exchange with an agent had the human's question
        // encrypted and the agent's reply in plaintext, in the same room.
        client: speakingClient,
        readerFor: readerForRoom,
        nameFor: agentNameForRoom,
        // permission.v2's durable binding: what a room's answer is judged against.
        permissionRecords: {
          record: recordPermissionRequest,
          noteEvent: notePermissionEvent,
          settle: (session, payload, post) =>
            settleFromSessionEvent(session, payload, { ...post, displayNameFor: (id) => principalLabel(id) }),
        },
        speak: voiceReplier.speakTurn,
        // A turn spoken in a superdial call is answered to the call instead of by a voice note.
        // One the caller cancelled at hang-up ends silently, with no reply to the call.
        ...(calls
          ? {
              callReply: (reply: CallTurnReply) => calls.replyToCall(reply),
              callTurnCancelled: (inRoom: string, turnIds: readonly string[]) => calls.cancelledByCaller(inRoom, turnIds),
            }
          : {}),
      }),
    noteTrigger: (sessionId: string, eventId: string, opts?: { voice?: boolean; callTurns?: string[]; roomId?: string }) => {
      noteTurnTrigger(sessionId, eventId, opts);
      // Spoken turns are noted in their room: a cancel names its room, and a turn id is its room's.
      if (calls && opts?.roomId && opts.callTurns) noteCallTurns(opts.roomId, sessionId, opts.callTurns);
    },
    // A prompt that lost the busy race forgets its spoken turns too, until it is sent again: a
    // cancel for one must not find the turn that won.
    forgetTrigger: (sessionId: string, eventId: string, spoken?: { roomId: string; turnIds: string[] }) => {
      forgetTurnTrigger(sessionId, eventId);
      if (spoken) forgetCallTurns(spoken.roomId, spoken.turnIds);
    },
    unansweredCallTurns: (roomId: string, turnIds: string[]) => void calls?.replyUnanswered(roomId, turnIds),
    displayNameFor: (principalId: string) => principalLabel(principalId),
  };

  // Whatever a restart left waiting for its key: tried once now, then on every transaction that
  // carries keys. Not awaited, so a slow read never holds the hub's boot.
  if (crypto) {
    retryPendingDecrypts(inboundDeps).catch((err) =>
      log.error("could not retry the messages waiting for their keys", {
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  return {
    client: speakingClient,
    config: cfg,
    provisionDeps,
    calls,

    expirePermissions: () =>
      expirePermissionsLogged({
        // The session's owner is who `requireLive` scopes on, as for an answer.
        cancel: async (record) => {
          const [session] = await db
            .select({ userId: acpSessions.userId })
            .from(acpSessions)
            .where(eq(acpSessions.id, record.sessionId))
            .limit(1);
          return session ? cancelPermission(session.userId, record.sessionId, record.requestSeq, "expired") : false;
        },
        say: async (roomId, body) => {
          const agent = await roomAgentUser(roomId, cfg.domain);
          return agent ? speakingClient.sendText(agent, roomId, body) : null;
        },
        sendOutcome: async (roomId, content) => {
          const agent = await roomAgentUser(roomId, cfg.domain);
          return agent ? speakingClient.sendCustomEvent(agent, roomId, PERMISSION_OUTCOME_TYPE, content) : null;
        },
      }),

    settleElicitation: async (elicitationId, roomId) => {
      // Claim first: the line in the room is the visible half, and posting it before
      // claiming would let two sweeps both post and only one record it.
      if (!(await claimElicitationOutcome(elicitationId))) return false;
      const speaker = await roomSpeakerFor(roomId, cfg.domain);
      if (speaker) {
        await speakingClient.sendText(
          speaker,
          roomId,
          "That question is closed — it was answered on the board, or the agent has moved on.",
        );
      }
      return true;
    },

    settleDelivery: async (gateId, opts) => {
      // A follow-up this hub never posted, or one still being sent, has no card to settle.
      const row = await recordedDelivery(gateId);
      if (!row) return false;
      const deps = { claimOutcome: claimDeliveryOutcome, reply: replyInRoom, sendOutcome: sendOutcomeInRoom };
      return settleDeliveryOutcome(gateId, "settled_elsewhere", null, row.roomId, row, deps, { moved: opts?.moved === true });
    },

    settleAttention: async (key: WaitKey, opts) => {
      // A card this hub never posted, or one still being sent, has nothing to close.
      const row = await recordedAttention(key);
      if (!row) return false;
      return settleAttentionOutcome(row, "settled_elsewhere", null, row.roomId, {
        claimOutcome: claimAttentionOutcome,
        reply: replyInRoom,
        sendOutcome: sendAttentionOutcome,
        onClosed: clearAttentionDecision,
      }, { moved: opts?.moved === true });
    },

    settleGate: async (gateId, decision, decidedBy, chosen, heldUntil) => {
      const [row] = await db
        .select()
        .from(matrixGateEvents)
        .where(eq(matrixGateEvents.gateId, gateId))
        .limit(1);
      // A gate this hub never posted has no room card to settle, which is not a failure: the
      // sweep asks about every gate the board decided, including ones from before this bridge.
      if (!row) return false;

      await settleGateOutcome(
        { gateId, decision, decidedBy, chosen: chosen ?? null, heldUntil: heldUntil ?? null },
        row.roomId,
        { boardId: row.boardId, eventId: row.eventId, proseEventId: row.proseEventId },
        {
          markOutcomePosted: async (id) => {
            const claimed = await db
              .update(matrixGateEvents)
              .set({ outcomePostedAt: new Date() })
              .where(and(eq(matrixGateEvents.gateId, id), isNull(matrixGateEvents.outcomePostedAt)))
              .returning({ gateId: matrixGateEvents.gateId });
            return claimed.length > 0;
          },
          displayNameFor: (principalId) => principalLabel(principalId),
          reply: async (roomId, body) => {
            const speaker = await roomSpeakerFor(roomId, cfg.domain);
            if (speaker) await speakingClient.sendText(speaker, roomId, body);
          },
          sendOutcome: async (roomId, content) => {
            const speaker = await roomSpeakerFor(roomId, cfg.domain);
            return speaker ? speakingClient.sendCustomEvent(speaker, roomId, GATE_OUTCOME_TYPE, content) : null;
          },
        },
      );
      return true;
    },

    onCryptoTransaction: crypto
      ? async (tx) => {
          // Our namespace, minus the agents that keep their own keys. A
          // harness-mode station reads its own rooms; a machine built here for
          // one of those takes an identity it then cannot use.
          const notHarness = await bridgeModeOnly();
          await feedAgents(
            crypto,
            tx,
            (userId) =>
              userId.startsWith("@agent_") &&
              userId.endsWith(`:${cfg.domain}`) &&
              notHarness(userId),
          );
          // New keys have just landed, which is the only thing that can turn a
          // message we could not read into one we can. Anything still waiting
          // gets another try here rather than staying unread forever.
          await retryPendingDecrypts(inboundDeps);
        }
      : null,

    async close() {
      await crypto?.close();
    },

    async provision(stationId: string) {
      await provisionStation(stationId, provisionDeps);
    },

    async onEvent(event) {
      // A call membership is state, never a message: `handleRoomMessage` would drop it unread.
      // Only queued here: the join it causes is not waited for, so it never holds the transaction.
      if (event.type === CALL_MEMBER_TYPE) {
        await calls?.onCallMember(event);
        return;
      }
      await handleRoomMessage(event, inboundDeps);
    },

    async onProvisionAlias(alias: string) {
      // Both alias shapes, resolved by the same `stationForAlias` the route
      // in front of this one gates on — fix round 4. Round 3 wrote the
      // two-shape lookup out longhand here, and the route kept its own
      // narrower one, which is how an occupant-derived alias came to be
      // 404'd before this ever ran.
      await provisionStationForAlias(alias, provisionDeps);
    },
  };
}

/**
 * Provision every station at boot, and stream any session already running.
 *
 * Runs after the routes are mounted, so a homeserver that starts pushing
 * immediately finds somewhere to push to.
 */
/** The permission expiry sweep, never rejecting: a failure is logged and the next tick tries again. */
async function expirePermissionsLogged(deps: Parameters<typeof expirePermissions>[0]): Promise<number> {
  try {
    return await expirePermissions(deps);
  } catch (err) {
    log.error("permission expiry failed", { error: err instanceof Error ? err.message : String(err) });
    return 0;
  }
}

export async function startMatrixBridge(bridge: MatrixBridge): Promise<void> {
  const result = await provisionAll(bridge.provisionDeps);
  log.info("matrix bridge ready", {
    domain: bridge.config.domain,
    provisioned: result.provisioned,
    failed: result.failed,
  });
}

export { attachRoomToSession };
