/**
 * The loops the bridge supervisor runs, one per rostered agent, and what happens when one ends.
 *
 * **A loop that ended stayed registered as running.** Its handle was kept in the live map until a
 * roster edit stopped it, and the reconciler only compares revisions, so a loop that halted (one
 * 401, 2026-12-09) or threw was never restarted, and a disable and re-enable inside one reconcile
 * tick changed nothing it could see. Now every exit is logged with the agent and its reason, and
 * the loop is restarted after a backoff unless its row was disabled or removed meanwhile.
 *
 * A watchdog, run on each supervisor tick, restarts a loop that is between cycles and has not
 * started one for far longer than any wait it takes. A cycle in flight is never cut short: a cycle
 * lasts as long as the card's work (`loop.ts`), so a long one is reported, once, and left alone.
 */
import type { BridgeAgentSecrets } from "./roster";
import { loopKey, type LoopRegistry } from "./reconcile";
import type { LoopExit, LoopHandle } from "./loop";
import { AUTH_ATTENTION_AFTER, publishLoopStatus, type BridgeLoopStatus } from "./loop-status";

/** The first restart's wait; it doubles for each restart in a row, to `RESTART_MAX_MS`. */
const RESTART_BASE_MS = 10_000;
const RESTART_MAX_MS = 15 * 60_000;
/** A loop that ran this long before ending starts its restart backoff from the base again. */
const HEALTHY_AFTER_MS = 10 * 60_000;
/** Between cycles, the longest wait is the parked ceiling (15 minutes); twice that is overdue. */
const OVERDUE_MS = 30 * 60_000;
/** A cycle in flight this long is reported once (not stopped: it may be a long card). */
const LONG_CYCLE_MS = 60 * 60_000;

export interface SupervisedRegistry extends LoopRegistry {
  /** The watchdog's pass. Called on each supervisor tick. */
  watch(): void;
  status(key: string): BridgeLoopStatus | undefined;
  keys(): string[];
  stopAll(): Promise<void>;
}

interface Entry {
  handle: LoopHandle;
  revision: string;
  startedAt: number;
  /** A stop the registry asked for: its exit is not a restart. */
  stopping: boolean;
  /** The watchdog stopped it; its exit is reported as overdue. */
  overdue: boolean;
  ended?: { reason: string; at: number; restartAt: number; timer: ReturnType<typeof setTimeout> };
  longCycleReported?: number;
  unpublish: () => void;
}

const iso = (ms: number) => new Date(ms).toISOString();

export function createLoopRegistry(deps: {
  startLoop: (agent: BridgeAgentSecrets) => LoopHandle;
  log: (message: string, meta?: Record<string, unknown>) => void;
  restartBaseMs?: number;
  restartMaxMs?: number;
  healthyAfterMs?: number;
  overdueMs?: number;
  longCycleMs?: number;
  now?: () => number;
}): SupervisedRegistry {
  const now = deps.now ?? Date.now;
  const log = deps.log;
  const live = new Map<string, Entry>();
  const restarts = new Map<string, number>();

  const status = (key: string): BridgeLoopStatus | undefined => {
    const entry = live.get(key);
    if (!entry) return undefined;
    const a = entry.handle.activity();
    const refusals = a.authRefusals;
    return {
      state: entry.ended ? "restarting" : refusals && refusals.count >= AUTH_ATTENTION_AFTER ? "credential-refused" : "claiming",
      cycles: a.cycles,
      lastCycleAt: a.lastCycleAt === undefined ? null : iso(a.lastCycleAt),
      ...(a.cycleSince === undefined ? {} : { cycleSince: iso(a.cycleSince) }),
      ...(refusals ? { credentialRefusals: { count: refusals.count, status: refusals.status, path: refusals.path,
        since: iso(refusals.since), lastAt: iso(refusals.lastAt) } } : {}),
      ...(entry.ended ? { ended: { reason: entry.ended.reason, at: iso(entry.ended.at), restartAt: iso(entry.ended.restartAt) } } : {}),
      restarts: restarts.get(key) ?? 0,
    };
  };

  const exited = (key: string, entry: Entry, exit: LoopExit) => {
    if (entry.stopping || live.get(key) !== entry) return;
    const at = now();
    const prior = at - entry.startedAt >= (deps.healthyAfterMs ?? HEALTHY_AFTER_MS) ? 0 : (restarts.get(key) ?? 0);
    restarts.set(key, prior + 1);
    const max = deps.restartMaxMs ?? RESTART_MAX_MS;
    // A foreign run is a configuration or bridge bug: claiming again walks back into it, so it is
    // retried at the ceiling, not in seconds. Everything else starts from the base.
    const delay = exit.reason === "foreign-run" ? max : Math.min((deps.restartBaseMs ?? RESTART_BASE_MS) * 2 ** Math.min(prior, 30), max);
    const reason = entry.overdue ? "overdue" : exit.reason;
    log("the agent's loop ended; it restarts after a backoff unless its row is disabled or removed", {
      agent: key,
      reason,
      ...(exit.reason === "foreign-run" && exit.run !== undefined ? { run: exit.run } : {}),
      ...(exit.reason === "threw" ? exit.error : {}),
      restartInMs: delay,
      restarts: prior + 1,
    });
    const timer = setTimeout(() => {
      // The next reconcile tick starts it again if the row still wants it.
      if (live.get(key) === entry && !entry.stopping) {
        live.delete(key);
        entry.unpublish();
      }
    }, delay);
    (timer as { unref?: () => void }).unref?.();
    entry.ended = { reason, at, restartAt: at + delay, timer };
  };

  return {
    running: () => new Map([...live].map(([k, v]) => [k, v.revision])),
    keys: () => [...live.keys()],
    status,
    start(agent) {
      const key = loopKey(agent);
      // Never two loops on one key: a second would be orphaned here, unstoppable by any later
      // roster edit, and would drive the same strict run as the first (#776).
      if (live.has(key)) throw new Error("a loop is already running for this agent");
      const handle = deps.startLoop(agent);
      const entry: Entry = { handle, revision: agent.revision, startedAt: now(), stopping: false, overdue: false,
        unpublish: () => {} };
      live.set(key, entry);
      entry.unpublish = publishLoopStatus(key, () => status(key));
      void handle.done.then((exit) => exited(key, entry, exit));
    },
    async stop(key, why = "removed") {
      const entry = live.get(key);
      if (!entry) return;
      entry.stopping = true;
      if (entry.ended) clearTimeout(entry.ended.timer);
      // Drain, not abandon: `stop()` waits for the in-flight card. See `LoopRegistry.stop`. A
      // rebuild hands strict work over instead, because the successor resumes it.
      log(
        why === "rebuild"
          ? "the row was edited; handing the current card to the rebuilt loop"
          : "no longer rostered; finishing the current card and stopping",
        { agent: key },
      );
      await entry.handle.stop({ handover: why === "rebuild" });
      if (live.get(key) === entry) live.delete(key);
      entry.unpublish();
    },
    watch() {
      const at = now();
      for (const [key, entry] of live) {
        if (entry.stopping || entry.ended || entry.overdue) continue;
        const a = entry.handle.activity();
        if (a.cycleSince !== undefined) {
          if (at - a.cycleSince >= (deps.longCycleMs ?? LONG_CYCLE_MS) && entry.longCycleReported !== a.cycleSince) {
            entry.longCycleReported = a.cycleSince;
            log("the agent's loop has had one cycle in flight for a long time; it is left to finish", {
              agent: key, since: iso(a.cycleSince), minutes: Math.floor((at - a.cycleSince) / 60_000),
            });
          }
          continue;
        }
        if (at - (a.lastCycleAt ?? entry.startedAt) >= (deps.overdueMs ?? OVERDUE_MS)) {
          // Between cycles, so nothing is in flight: stopping it abandons no work. Its exit is
          // handled like any other, restarted after the backoff.
          entry.overdue = true;
          log("the agent's loop has not started a cycle for far longer than any wait it takes; restarting it", {
            agent: key, lastCycleAt: a.lastCycleAt === undefined ? null : iso(a.lastCycleAt),
          });
          void entry.handle.stop();
        }
      }
    },
    async stopAll() {
      const entries = [...live.values()];
      for (const entry of entries) {
        entry.stopping = true;
        if (entry.ended) clearTimeout(entry.ended.timer);
      }
      await Promise.all(entries.map((e) => e.handle.stop()));
      for (const entry of entries) entry.unpublish();
      live.clear();
    },
  };
}
