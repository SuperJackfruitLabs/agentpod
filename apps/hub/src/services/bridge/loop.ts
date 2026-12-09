import { probeSalaamWork } from "./salaam-dispatch";
/**
 * The bridge process: one hub process multiplexing many agent identities, each
 * with its own claim-and-lease loop.
 *
 * One process, not one per agent — the hub already owns the station connections
 * and the ACP session machinery, and a second process would need a second copy
 * of both. What is *not* shared is identity: each loop holds its own `spa_`
 * token, because an agent's authority is its own rather than a projection of
 * whoever dispatched it.
 *
 * Off unless `ENABLE_SUPERPIPELINE_BRIDGE=true`. A hub that has not opted in
 * constructs nothing here and behaves exactly as it does today.
 */

import { startBenchClearing } from "./bench-clearing";
import * as acpSessions from "../acp";
import { BRIDGE_SOURCE, isBridgeEnabled, loadBridgeConfig, type BridgeAgentConfig } from "./config";
import { reconcileRoster, type ReconcileState } from "./reconcile";
import { bridgePlaneCredential, forgetPreviousToken, readEveryBridgeRoster, type BridgeAgentSecrets } from "./roster";
import { BOOTSTRAP_TENANT_ID } from "../../db/schema/tenants";
import { runOnce, type AcpPort, type DispatchResult } from "./dispatch";
import { SuperpipelineApiError, SuperpipelineClient, fetchAdapter } from "./superpipeline";
import { createLogger } from "../../utils/logger";
import { onWorkAvailable } from "./work-wake";
import { checkpointRuntimeResolver } from "./checkpoint-port";
import { stationBenchBusy } from "./checkpoint-remote";
import { checkpointCycle, createCheckpointRefusalLog } from "./checkpoint-isolation";
import { createQuietLog } from "./quiet-log";

export { createQuietLog } from "./quiet-log";
import { BridgeCredentialRefused } from "./plane-credential";
import { errorFacts, type ErrorFacts } from "./checkpoint-log";
import { createLoopRegistry } from "./loop-supervisor";
import { AUTH_ATTENTION_AFTER } from "./loop-status";

/** How long to wait after a claim that found nothing. */
const DEFAULT_POLL_MS = 5_000;
/** How long to wait after an error, so a broken board is not hammered. */
const DEFAULT_BACKOFF_MS = 30_000;
/**
 * The ceiling on a parked attempt's backoff. An attempt parked for reconciliation is re-checked
 * at the backoff, then twice that, and so on up to this, so a long-parked attempt is looked at a
 * few times an hour rather than every cycle.
 */
const DEFAULT_MAX_PARKED_BACKOFF_MS = 15 * 60_000;
/** The longest a still-running checkpoint run waits between status reads (DispatchResult.recheckMs). */
const MAX_RUNNING_RECHECK_MS = 10_000;

export interface AgentLoopOptions {
  /**
   * One work cycle. Injected so the loop's control flow is testable alone. `handover` is aborted
   * when the loop is stopped for a rebuild: a strict driver then yields its run to the successor.
   */
  run: (handover: AbortSignal) => Promise<DispatchResult>;
  pollMs?: number;
  backoffMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  onFault?: (result: DispatchResult) => void;
  log?: (message: string, meta?: Record<string, unknown>) => void;
  /**
   * Subscribe to "work is ready on this loop's board" (`work-wake.ts`); returns the unsubscribe.
   * A wake ends the idle poll early, so a fresh card is claimed at once rather than after the
   * poll. Only the idle wait: a backoff after an error or an unready station is never cut short.
   * A wake that lands while a cycle runs skips the next idle wait once, since the claim it made
   * may have raced the card. Absent: the poll alone, as before.
   */
  wake?: (wake: () => void) => () => void;
  /** The ceiling on the exponential backoff for an attempt that stays parked. */
  maxBackoffMs?: number;
  /** Test seam for the quiet-outcome log's clock. */
  now?: () => number;
  /** How long a repeated quiet outcome stays unlogged. Default: the checkpoint refusal interval. */
  relogMs?: number;
  /** Consecutive credential refusals before the loop says it needs attention. Default `AUTH_ATTENTION_AFTER`. */
  authAttentionAfter?: number;
}

/** Why a loop ended. A loop never ends without one, and never by rejecting. */
export type LoopExit =
  | { reason: "stopped" }
  | { reason: "foreign-run"; run?: string }
  | { reason: "threw"; error: ErrorFacts };

/** What a running loop is doing, for the supervisor's watchdog and the roster's status. Times in ms. */
export interface LoopActivity {
  cycles: number;
  /** When the last cycle started. */
  lastCycleAt?: number;
  /** When the cycle in flight started; absent between cycles. */
  cycleSince?: number;
  /** The current run of consecutive credential refusals; cleared by the first cycle that returns. */
  authRefusals?: { count: number; status: number; path: string; since: number; lastAt: number };
}

export interface LoopHandle {
  /**
   * Resolves once the loop has left its current cycle. With `handover`, the current cycle is also
   * asked to yield strict work it is driving, so a rebuilt loop can resume it (#776); without it,
   * the cycle drains as before.
   */
  stop(opts?: { handover?: boolean }): Promise<void>;
  /** Resolves, never rejects, when the loop exits: a stop, a foreign run, or an unexpected error. */
  done: Promise<LoopExit>;
  activity(): LoopActivity;
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });

/**
 * Claim, work, repeat.
 *
 * **A `foreign-run` halts the loop.** It means this agent drove a run belonging
 * to another agent, which is a bug in configuration or in the bridge itself,
 * and claiming again walks straight back into it. A lost lease is the opposite:
 * ordinary, expected, and a reason to claim again immediately — the card has
 * been re-queued and someone should pick it up.
 *
 * Every exit resolves `done` with its reason; the supervisor (`loop-supervisor.ts`) logs it and
 * restarts the loop unless its row was disabled or removed.
 */
export function startAgentLoop(opts: AgentLoopOptions): LoopHandle {
  const sleep = opts.sleep ?? defaultSleep;
  const log = opts.log ?? (() => {});
  const now = opts.now ?? Date.now;
  const quiet = createQuietLog(log, { ...(opts.now ? { now: opts.now } : {}), ...(opts.relogMs ? { relogMs: opts.relogMs } : {}) });
  const activity: LoopActivity = { cycles: 0 };
  const controller = new AbortController();
  const handover = new AbortController();
  // The idle wait in progress, so a wake can end it; a wake with none in progress is remembered.
  let idleWait: AbortController | null = null;
  let wokenMidCycle = false;
  const unsubscribe = opts.wake?.(() => {
    if (idleWait) idleWait.abort();
    else wokenMidCycle = true;
  });
  const idle = async (): Promise<void> => {
    // A stop that landed during the cycle ends the loop now, not after a poll it can no longer cut short.
    if (controller.signal.aborted) return;
    if (wokenMidCycle) {
      wokenMidCycle = false;
      return;
    }
    const wait = new AbortController();
    const stop = () => wait.abort();
    controller.signal.addEventListener("abort", stop, { once: true });
    idleWait = wait;
    try {
      await sleep(opts.pollMs ?? DEFAULT_POLL_MS, wait.signal);
    } finally {
      idleWait = null;
      controller.signal.removeEventListener("abort", stop);
    }
    // A wake that ended this wait is spent; one that came during the cycle before it is, too.
    wokenMidCycle = false;
  };

  const loop = async (): Promise<LoopExit> => {
    let cycle = 0;
    let lastFailedRun: string | undefined;
    // The unreported outcome last seen and how many cycles in a row it has repeated.
    let parkedKey: string | undefined;
    let parkedStreak = 0;
    while (!controller.signal.aborted) {
      // **Liveness, not decoration.** Twice now a bridge agent has stopped and left nothing
      // behind: a 401 retried into noise, then a cycle that never came back. Both were invisible
      // because a loop that is neither erroring nor idling logs nothing at all, and a silent
      // agent is indistinguishable from a quiet board.
      //
      // One line per cycle at DEBUG-ish volume — a cycle is at minimum five seconds — is a cheap
      // price for being able to answer "is it still going round?" without attaching a debugger
      // to production, which is exactly the question that could not be answered on 2026-09-08.
      log("cycle", { n: ++cycle });
      activity.cycles = cycle;
      activity.lastCycleAt = activity.cycleSince = now();
      let result: DispatchResult;
      try {
        // NOT bounded by a deadline, and that is deliberate. `runOnce` drives the claimed run
        // to completion — it creates the session, prompts, streams activities and heartbeats —
        // so a legitimate cycle lasts as long as the agent's work, and `permissionWaitMs`
        // alone defaults to thirty minutes. A cycle deadline here would abandon real work
        // mid-run. What must be fast is the READINESS PROBE, and that is bounded where it is
        // made, in `dispatch.ts`.
        result = await opts.run(handover.signal);
        activity.cycleSince = undefined;
        activity.authRefusals = undefined;
      } catch (err) {
        activity.cycleSince = undefined;
        // **A credential refusal is backed off, never a halt.**
        //
        // A 401 means superpipeline did not recognise this agent's credential; a 403 that it
        // refused the act. This used to halt the loop for good, on the reasoning that a refused
        // credential needs a person (2026-09-04: a token whose agent was deleted three days
        // earlier, polled into 8,640 identical 401s a day). Then on 2026-12-09 the board refused
        // valid, unexpired grants for about 45 seconds, and one 401 halted an agent with nothing
        // to change: a card that reached its stage half an hour later was never claimed.
        //
        // So both cases are served without a halt. The credential is exchanged again on every
        // request (nothing caches a grant), so the next cycle asks with a fresh one. The wait
        // doubles while the refusals continue, up to the parked ceiling, so a dead token is a
        // request every fifteen minutes, not every thirty seconds. The refusal is said once per
        // interval with a count, and after `AUTH_ATTENTION_AFTER` in a row it is said at error
        // level and shown on the roster row (`loop` in the bridge agent list): a person sees it.
        if (err instanceof SuperpipelineApiError && (err.status === 401 || err.status === 403)) {
          const at = now();
          const prior = activity.authRefusals;
          const streak = {
            count: (prior?.count ?? 0) + 1, status: err.status, path: err.path, since: prior?.since ?? at, lastAt: at,
          };
          activity.authRefusals = streak;
          const wait = Math.min((opts.backoffMs ?? DEFAULT_BACKOFF_MS) * 2 ** Math.min(streak.count - 1, 30),
            opts.maxBackoffMs ?? DEFAULT_MAX_PARKED_BACKOFF_MS);
          quiet(`credential-refused:${err.status}`,
            "superpipeline refused this agent's credential; backing off, then exchanging again",
            { status: err.status, path: err.path, failures: streak.count, backoffMs: wait });
          if (streak.count === (opts.authAttentionAfter ?? AUTH_ATTENTION_AFTER))
            log("needs attention: superpipeline keeps refusing this agent's credential", {
              status: err.status,
              path: err.path,
              failures: streak.count,
              since: new Date(streak.since).toISOString(),
              hint:
                "if the token or sign-in no longer resolves to an agent on that board, re-mint it in superpipeline " +
                "and update this agent under Bridge in the console, or disable it there; the loop keeps retrying",
            });
          await sleep(wait, controller.signal);
          continue;
        }
        // A refused plane grant is refused before any request is sent (an exchange that came back
        // without the `claim` scope, a binding that changed). It will not come right by itself on
        // the next cycle, so it is named once, then once per interval, and backed off.
        if (err instanceof BridgeCredentialRefused) {
          quiet(`credential:${err.reason}`, "the agent's plane credential was refused; nothing was claimed, backing off",
            { reason: err.reason });
          await sleep(opts.backoffMs ?? DEFAULT_BACKOFF_MS, controller.signal);
          continue;
        }
        // Named by class and redacted message, once per class per interval: a cycle that throws
        // every backoff is one line every fifteen minutes with a count, not 2,880 a day.
        const facts = errorFacts(err);
        quiet(`threw:${facts.errorClass}`, "a claim cycle threw; backing off", { ...facts });
        await sleep(opts.backoffMs ?? DEFAULT_BACKOFF_MS, controller.signal);
        continue;
      }

      // **A failed dispatch is never silent.** A strict Salaam run that fails on resume
      // used to return here unlogged, and the next cycle resumed it again: 2026-10-23, a
      // card sat "working" through hundreds of cycles with nothing in the log saying why.
      // The same run failing twice in a row also backs off, so a resume loop is not a storm.
      if (result.status === "failed") {
        log("the dispatch failed", { run: result.externalRunId, reason: result.reason });
        const repeat = result.externalRunId !== undefined && result.externalRunId === lastFailedRun;
        lastFailedRun = result.externalRunId;
        if (repeat) await sleep(opts.backoffMs ?? DEFAULT_BACKOFF_MS, controller.signal);
        continue;
      }
      lastFailedRun = undefined;

      if (result.status === "foreign-run") {
        // Never retried, and never claimed past: an agent driving another
        // agent's run repeats until someone looks.
        log("halting: a run belonged to another agent", { run: result.externalRunId });
        opts.onFault?.(result);
        return result.externalRunId === undefined ? { reason: "foreign-run" } : { reason: "foreign-run", run: result.externalRunId };
      }

      if (result.status === "blocked") {
        log("the card cannot run as written; it waits on a person", {
          run: result.externalRunId,
          reason: result.reason,
        });
      }

      if (result.status === "idle") {
        // Nothing to claim is a reason too, recorded once per interval rather than every poll.
        quiet("idle", "no claim this cycle: nothing to claim", { status: "idle" });
        await idle();
        continue;
      }

      // **Never silent, never immediate.** `unreported` used to fall through to the next cycle with
      // no line and no wait. From a dedicated checkpoint path that parks every cycle, that was a
      // spin of about two cycles a second that nothing in the log admitted to.
      // The same attempt parked again doubles the wait, up to a ceiling: reconciliation that did not
      // resolve in one backoff rarely resolves in the next, and each check costs authority reads,
      // a node round trip and a log line in the orchestrator.
      // The benign unreported: a checkpoint run still going after the hub's execute wait. Not a
      // fault, so no backoff, no streak and no warning: a short, bounded wait and a status read.
      if (result.status === "unreported" && result.recheckMs !== undefined) {
        const wait = Math.min(Math.max(result.recheckMs, 0), MAX_RUNNING_RECHECK_MS);
        quiet(`running:${result.attemptId ?? ""}`, "the checkpoint task is still running; checking again shortly", {
          ...(result.externalRunId === undefined ? {} : { run: result.externalRunId }),
          ...(result.attemptId === undefined ? {} : { attempt: result.attemptId }),
          recheckMs: wait,
        });
        parkedKey = undefined;
        parkedStreak = 0;
        await sleep(wait, controller.signal);
        continue;
      }
      if (result.status === "unreported") {
        const key = `${result.attemptId ?? result.externalRunId ?? ""}:${result.reason ?? ""}`;
        parkedStreak = key === parkedKey ? parkedStreak + 1 : 1;
        parkedKey = key;
        const base = opts.backoffMs ?? DEFAULT_BACKOFF_MS;
        const wait = Math.min(base * 2 ** Math.min(parkedStreak - 1, 30), opts.maxBackoffMs ?? DEFAULT_MAX_PARKED_BACKOFF_MS);
        quiet(`unreported:${result.reason ?? ""}`, "the cycle ended unreported; backing off", {
          status: result.status,
          ...(result.externalRunId === undefined ? {} : { run: result.externalRunId }),
          ...(result.attemptId === undefined ? {} : { attempt: result.attemptId }),
          ...(result.reason === undefined ? {} : { reason: result.reason }),
          backoffMs: wait,
        });
        await sleep(wait, controller.signal);
        continue;
      }
      parkedKey = undefined;
      parkedStreak = 0;

      // **The anti-storm rule.** Both of these mean the work could not start,
      // and both leave the card claimable — so the next cycle would claim it
      // straight back. At the poll interval that is a claim/release every five
      // seconds for as long as the station is down: a stuck card traded for a
      // busy one and a board full of churn. They wait out the error backoff
      // instead, which is also long enough for a node-agent to reconnect.
      if (result.status === "not-ready" || result.status === "released") {
        log(result.status === "not-ready" ? "the station is not ready; backing off" : "the claim was handed back; backing off", {
          run: result.externalRunId,
          reason: result.reason,
        });
        await sleep(opts.backoffMs ?? DEFAULT_BACKOFF_MS, controller.signal);
      }
    }
    return { reason: "stopped" };
  };

  // **Never a rejection, never silent.** Anything that escapes a cycle's own handling (a sleep, a
  // log sink, a result handler throwing) used to reject `done`, which nothing awaited until a stop:
  // the loop was gone with no line. It is named here and handed to the supervisor as a reason.
  const done: Promise<LoopExit> = loop()
    .catch((err: unknown): LoopExit => {
      activity.cycleSince = undefined;
      const error = errorFacts(err);
      try { log("halting: the loop ended on an unexpected error", { ...error }); }
      catch { /* the log sink threw */ } // silent-catch-ok: the exit reason still reaches the supervisor, which logs it
      return { reason: "threw", error };
    })
    .finally(() => unsubscribe?.());

  return {
    done,
    activity: () => ({ ...activity, ...(activity.authRefusals ? { authRefusals: { ...activity.authRefusals } } : {}) }),
    async stop(stopOpts) {
      if (stopOpts?.handover) handover.abort();
      controller.abort();
      await done;
    },
  };
}

/** The hub's real ACP machinery, behind the port a dispatch talks to. */
const hubAcpPort: AcpPort = {
  strictWork: probeSalaamWork,
  stationReady: ({ stationId, tenantId }) => acpSessions.stationReadiness({ tenantId }, stationId),
  createSession: async (input) => {
    const row = await acpSessions.createSession(input);
    return { id: row.id, libraryTools: acpSessions.sessionHasLibraryTools(row.id) };
  },
  promptSession: (userId, sessionId, text, run) => acpSessions.promptSession(userId, sessionId, text, [], run),
  renewExecution: (userId,sessionId,run) => acpSessions.renewExecution(userId,sessionId,run),
  ensureStrictSession: (userId, sessionId) => acpSessions.ensureSalaamLive(userId, sessionId),
  subscribe: (sessionId, fn) => acpSessions.subscribe(sessionId, fn),
  withStationLock: (stationId, fn) => acpSessions.withStationOpenLock(stationId, fn),
  endSession: (userId, sessionId, reason) => acpSessions.endSession(userId, sessionId, reason),
  closeStationSessions: ({ tenantId, stationId }, reason) => acpSessions.closeStationSessions(tenantId, stationId, reason),
  answerPermission: (userId, sessionId, requestSeq, optionId, answeredBy) =>
    acpSessions.answerPermission(userId, sessionId, requestSeq, optionId, answeredBy),
};

/**
 * `deps.log` takes (message, meta) with no level, so the default sink derives one: a halt is an
 * error, anything carrying an `error` in its meta is a warning, the rest is routine.
 */
export function bridgeLogLevel(message: string, meta?: Record<string, unknown>): "info" | "warn" | "error" {
  if (message.startsWith("halting") || message.startsWith("needs attention")) return "error";
  if (message.startsWith("superpipeline refused") || message.startsWith("the agent's loop")) return "warn";
  if (message.startsWith("checkpoint dispatch refused")) return "warn";
  if (meta && meta.error !== undefined) return "warn";
  return "info";
}

export interface BridgeHandle {
  /** The keys currently running. Changes as the roster does. */
  readonly agents: string[];
  stop(): Promise<void>;
}

/**
 * `forgetPreviousToken` for one row, at most once per loop. A failed write is logged and tried
 * again on the next accepted claim; it never fails the claim.
 */
export function forgetOnce(tenantId: string, key: string, log: (m: string, meta?: Record<string, unknown>) => void,
  forget: (tenantId: string, key: string) => Promise<void> = forgetPreviousToken): () => void {
  let state: "kept" | "forgetting" | "forgotten" = "kept";
  return () => {
    if (state !== "kept") return;
    state = "forgetting";
    void (async () => {
      try {
        await forget(tenantId, key);
        state = "forgotten";
      } catch (error) {
        state = "kept";
        log("the roster row's previous claim token was not forgotten; retried on the next claim",
          { agent: key, error: error instanceof Error ? error.message : String(error) });
      }
    })();
  };
}

/** How often the roster is re-read. A console edit takes effect within one of these. */
const RECONCILE_MS = 10_000;

/**
 * Supervise a loop per rostered agent, or return null when the bridge is off.
 *
 * Called from `src/index.ts` after the sweeper, mirroring `registerEnabledProvisioners()`: a
 * subsystem that is off is not constructed.
 *
 * **This used to read an environment variable once and be done.** The roster is a table now
 * (`services/bridge/roster.ts`), so this became a supervisor: it ticks, diffs, and starts or stops
 * loops to match. An agent added in the console starts claiming within `RECONCILE_MS` with no
 * restart, which is the whole reason the roster moved.
 */
export async function startSuperpipelineBridge(
  deps: {
    acp?: AcpPort;
    log?: (m: string, meta?: Record<string, unknown>) => void;
    /** Test seam: the roster to reconcile against, in place of the table. */
    roster?: () => Promise<BridgeAgentSecrets[]>;
    reconcileMs?: number;
    /** Test seam: false starts no bench clearing sweep (bench-clearing.ts). */
    benchClearing?: false;
  } = {},
): Promise<BridgeHandle | null> {
  if (!isBridgeEnabled()) return null;

  const bridgeConfig = loadBridgeConfig();
  if (!bridgeConfig) return null;
  const { baseUrl } = bridgeConfig;

  const acp = deps.acp ?? hubAcpPort;
  const bridgeLog = createLogger("bridge");
  const log =
    deps.log ?? ((m: string, meta?: Record<string, unknown>) => bridgeLog[bridgeLogLevel(m, meta)](m, meta));
  /**
   * superpipeline serves MCP at one origin-level path, not per board — the board is the agent's,
   * carried by its credential (`apps/api/src/index.ts`, `path === '/mcp'`). Derived from the
   * configured base URL rather than configured separately: two settings that must agree are one
   * setting an operator can get wrong.
   */
  const mcpUrl = new URL("/mcp", baseUrl).toString();

  const state: ReconcileState = {};

  // Starting, stopping, restarting an ended loop and the watchdog live in `loop-supervisor.ts`.
  const registry = createLoopRegistry({
    log,
    startLoop(agent) {
      const config: BridgeAgentConfig = {
        key: agent.key,
        boardId: agent.boardId,
        token: agent.token,
        stationId: agent.stationId,
        hubUserId: agent.hubUserId,
        mode: agent.mode,
        ...(agent.permissionWaitMs !== null ? { permissionWaitMs: agent.permissionWaitMs } : {}),
        ...(agent.maxConcurrency !== null ? { maxConcurrency: agent.maxConcurrency } : {}),
        ...(agent.profileKey !== null ? { profileKey: agent.profileKey } : {}),
        ...(agent.mcpToken !== null ? { mcpToken: agent.mcpToken } : {}),
      };
      const client = new SuperpipelineClient({
        baseUrl,
        boardId: agent.boardId,
        token: agent.token,
        ...(agent.credentialSource ? {credential: bridgePlaneCredential(agent)} : {}),
        // A row switched to its source keeps its old claim token until the source's first claim is
        // accepted; then that token is no longer the way back, and it is forgotten, once.
        ...(agent.credentialSource && agent.keepsPreviousToken
          ? { onClaimAccepted: forgetOnce(agent.tenantId ?? BOOTSTRAP_TENANT_ID, agent.key, log) }
          : {}),
        fetch: fetchAdapter,
      });
      // Looked up at every cycle's start, not once here: a stage changed with `fleet bench stage
      // set` installs a new profile with no restart, and a runtime kept from loop start refused it
      // as stale forever. An unavailable snapshot returns no dedicated runtime; ordinary work is unchanged.
      const tenantId = agent.tenantId ?? BOOTSTRAP_TENANT_ID;
      // A remote bench stage's turn runs on this row's station, through the hub's ACP port.
      const dedicated = checkpointRuntimeResolver(tenantId, agent.boardId, agent.stationId, agent.key,
        { acp, agent: config, tenantId, mcpUrl });
      // A checkpoint refusal never ends this agent's cycle; it is logged once per reason.
      const checkpointRefused = createCheckpointRefusalLog((m, meta) => log(m, { agent: agent.key, ...meta }));
      const handle = startAgentLoop({
        run: async (handover) => {
          return runOnce({
            handover,
            ...await checkpointCycle(dedicated(), client, checkpointRefused),
            checkpointRefused,
            acp,
            agent: config,
            // The roster row's own tenant (W5): the composite FK pins it to its station's, so the
            // ledger rows land where the station lives. A test-seam roster without one is the
            // tenant the roster below is read from.
            tenantId,
            source: BRIDGE_SOURCE,
            ...(bridgeConfig.ownWorkQuietMs === undefined ? {} : { ownWorkQuietMs: bridgeConfig.ownWorkQuietMs }),
            ...(bridgeConfig.ownWorkTimeoutMs === undefined ? {} : { ownWorkTimeoutMs: bridgeConfig.ownWorkTimeoutMs }),
            log,
            mcpUrl,
            // While a remote bench stage holds this station, no loop for it claims other board work.
            benchBusy: () => stationBenchBusy(tenantId, agent.stationId),
          });
        },
        log: (m, meta) => log(m, { agent: agent.key, ...meta }),
        wake: (fn) => onWorkAvailable(agent.boardId, fn),
      });
      log("claiming", describe(config, baseUrl));
      return handle;
    },
  });

  const readRoster =
    deps.roster ??
    (() =>
      // Every workspace's roster, each entry read under its own tenant (workspace authority, step 4).
      readEveryBridgeRoster((key, error) =>
        log("an agent's credential could not be read; it is not being claimed with", { agent: key, error }),
      ));

  const tick = async () => {
    try {
      registry.watch();
      await reconcileRoster(registry, await readRoster(), {
        state,
        onEmpty: () =>
          log(
            "enabled, but no agents are rostered — nothing will be claimed. Add one under " +
              "Bridge in the console.",
          ),
        onError: (key, error) => log("an agent could not be started", { agent: key, error }),
      });
    } catch (err) {
      // A database blip must not kill the supervisor: the next tick tries again.
      log("the roster could not be read", { ...errorFacts(err) });
    }
  };

  await tick();
  const timer = setInterval(() => void tick(), deps.reconcileMs ?? RECONCILE_MS);
  // A card's bench is kept from stage to stage and cleared once the card is done, cancelled or dormant.
  const clearing = deps.benchClearing === false ? undefined : startBenchClearing();

  return {
    get agents() {
      return registry.keys();
    },
    async stop() {
      clearInterval(timer);
      clearing?.stop();
      await registry.stopAll();
    },
  };
}

const describe = (agent: BridgeAgentConfig, baseUrl: string) => ({
  agent: agent.key,
  board: agent.boardId,
  station: agent.stationId,
  mode: agent.mode,
  baseUrl,
});
