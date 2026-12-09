/**
 * The loop's control flow, and the gate in front of it.
 *
 * The behaviour under test is the difference a 403 and a 409 make to what
 * happens NEXT: a lost lease is ordinary and the agent claims again; a run that
 * belonged to another agent halts the loop, because claiming again walks
 * straight back into the same bug.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { BRIDGE_ENV_FLAG } from "./config";
import type { DispatchResult } from "./dispatch";
import { SuperpipelineApiError } from "./superpipeline";
import { BridgeCredentialRefused } from "./plane-credential";
import { bridgeLogLevel, createQuietLog, startAgentLoop, startSuperpipelineBridge } from "./loop";

const saved = process.env[BRIDGE_ENV_FLAG];
afterEach(() => {
  if (saved === undefined) delete process.env[BRIDGE_ENV_FLAG];
  else process.env[BRIDGE_ENV_FLAG] = saved;
});

/** A run function that returns a scripted sequence, then idles forever. */
function scripted(...results: DispatchResult[]) {
  const calls: DispatchResult[] = [];
  return {
    calls,
    run: async (): Promise<DispatchResult> => {
      const next = results[calls.length] ?? ({ status: "idle" } as DispatchResult);
      calls.push(next);
      return next;
    },
  };
}

/** No real waiting: a poll resolves immediately unless the loop has stopped. */
const noSleep = async (_ms: number, signal: AbortSignal) => {
  if (signal.aborted) return;
};

describe("the loop keeps claiming", () => {
  test("a lost lease is ordinary — the agent claims again", async () => {
    const s = scripted(
      { status: "lease-superseded", externalRunId: "run_1" },
      { status: "reported", externalRunId: "run_2" },
    );
    const loop = startAgentLoop({ run: s.run, sleep: noSleep });
    while (s.calls.length < 3) await Promise.resolve();
    await loop.stop();

    expect(s.calls[0]!.status).toBe("lease-superseded");
    expect(s.calls[1]!.status).toBe("reported");
    expect(s.calls.length).toBeGreaterThanOrEqual(3);
  });

  test("a throw backs off instead of spinning", async () => {
    let calls = 0;
    const run = async (): Promise<DispatchResult> => {
      calls++;
      throw new Error("board unreachable");
    };
    let sleptFor = 0;
    const loop = startAgentLoop({
      run,
      backoffMs: 30_000,
      sleep: async (ms) => {
        sleptFor = ms;
      },
    });
    while (calls < 2) await Promise.resolve();
    await loop.stop();
    expect(sleptFor).toBe(30_000);
  });

  test("stop ends the loop", async () => {
    const s = scripted();
    const loop = startAgentLoop({ run: s.run, sleep: noSleep });
    await loop.stop();
    const seen = s.calls.length;
    await Promise.resolve();
    expect(s.calls.length).toBe(seen);
  });
});

describe("a rebuild hands strict work over (#776)", () => {
  test("stop with handover aborts the signal the running cycle holds; a plain stop drains", async () => {
    const seen: AbortSignal[] = [];
    let release!: () => void;
    const loopWith = () =>
      startAgentLoop({
        run: (handover) => {
          seen.push(handover);
          return new Promise<DispatchResult>((r) => (release = () => r({ status: "idle" })));
        },
        sleep: noSleep,
      });
    const rebuilt = loopWith();
    await Promise.resolve();
    const stopping = rebuilt.stop({ handover: true });
    expect(seen[0]!.aborted).toBe(true);
    release();
    await stopping;

    const removed = loopWith();
    await Promise.resolve();
    const draining = removed.stop();
    expect(seen[1]!.aborted).toBe(false);
    release();
    await draining;
  });
});

describe("a run that belonged to another agent halts the loop", () => {
  test("nothing is claimed after it", async () => {
    const s = scripted({ status: "foreign-run", externalRunId: "run_1" });
    const faults: DispatchResult[] = [];
    const loop = startAgentLoop({ run: s.run, sleep: noSleep, onFault: (r) => faults.push(r) });

    await loop.done;
    expect(s.calls).toHaveLength(1);
    expect(faults).toHaveLength(1);
    expect(faults[0]!.externalRunId).toBe("run_1");
  });

  test("a lost lease does NOT halt it — the two are not the same fact", async () => {
    const s = scripted({ status: "lease-superseded", externalRunId: "run_1" });
    const faults: DispatchResult[] = [];
    const loop = startAgentLoop({ run: s.run, sleep: noSleep, onFault: (r) => faults.push(r) });

    while (s.calls.length < 2) await Promise.resolve();
    await loop.stop();
    expect(faults).toHaveLength(0);
  });
});

describe("a failed dispatch is logged, and a repeating one backs off", () => {
  test("failed carries its reason into the log and the same run failing twice waits out the backoff", async () => {
    const s = scripted(
      { status: "failed", externalRunId: "run_1", reason: "Strict bounded progression was not acknowledged" },
      { status: "failed", externalRunId: "run_1", reason: "Strict bounded progression was not acknowledged" },
      { status: "idle" },
    );
    const slept: number[] = [];
    const lines: [string, Record<string, unknown> | undefined][] = [];
    const loop = startAgentLoop({
      run: s.run,
      pollMs: 5_000,
      backoffMs: 30_000,
      log: (m, meta) => lines.push([m, meta]),
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    while (s.calls.length < 3) await Promise.resolve();
    await loop.stop();

    const failed = lines.filter(([m]) => m === "the dispatch failed");
    expect(failed).toHaveLength(2);
    expect(failed[0]![1]).toEqual({ run: "run_1", reason: "Strict bounded progression was not acknowledged" });
    // First failure retries at once (a lost lease is ordinary); the repeat backs off.
    expect(slept[0]).toBe(30_000);
  });
});

describe("a station that is down does not become a claim storm", () => {
  test("a station that is not ready backs off — it does not poll every 5s", async () => {
    const s = scripted({ status: "not-ready", reason: "Node is offline." });
    const slept: number[] = [];
    const loop = startAgentLoop({
      run: s.run,
      pollMs: 5_000,
      backoffMs: 30_000,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    while (s.calls.length < 2) await Promise.resolve();
    await loop.stop();

    expect(slept[0]).toBe(30_000);
    expect(slept[0]).not.toBe(5_000);
  });

  test("a claim handed straight back backs off too — claim/release/claim is not a fix", async () => {
    // The card is back on the board the moment we release it, so an immediate
    // re-claim would take it again, fail again and churn the board.
    const s = scripted(
      { status: "released", externalRunId: "run_1" },
      { status: "released", externalRunId: "run_2" },
    );
    const slept: number[] = [];
    const loop = startAgentLoop({
      run: s.run,
      pollMs: 5_000,
      backoffMs: 30_000,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    while (s.calls.length < 2) await Promise.resolve();
    await loop.stop();

    expect(slept.slice(0, 2)).toEqual([30_000, 30_000]);
  });

  test("a reported run claims again immediately — the backoff is for faults only", async () => {
    const s = scripted({ status: "reported", externalRunId: "run_1" });
    const slept: number[] = [];
    const loop = startAgentLoop({
      run: s.run,
      pollMs: 5_000,
      backoffMs: 30_000,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    while (s.calls.length < 2) await Promise.resolve();
    await loop.stop();

    // Nothing after the reported cycle; the next cycle idles and polls.
    expect(slept).not.toContain(30_000);
  });
});

describe("off by default", () => {
  test("an unconfigured hub starts no bridge and touches nothing", async () => {
    delete process.env[BRIDGE_ENV_FLAG];
    let touched = false;
    const acp = new Proxy({} as never, {
      get() {
        touched = true;
        throw new Error("the bridge touched ACP while disabled");
      },
    });

    expect(await startSuperpipelineBridge({ acp })).toBeNull();
    expect(touched).toBe(false);
  });
});

/** The board's refusal of a claim. */
const boardRefusal = (status: number) => new SuperpipelineApiError(status, "/v1/boards/brd_x/claims", null, "a valid agent token is required");

describe("a credential superpipeline will not accept", () => {
  /**
   * Production, 2026-12-09: the board refused valid, unexpired grants for about 45 seconds. One
   * 401 on a claim halted the agent's loop for good, and the supervisor kept the halted loop
   * registered as running, so nothing restarted it and a card that reached its stage half an hour
   * later was never claimed. A refusal is backed off and asked again with a fresh exchange (the
   * credential is exchanged on every request; nothing caches a grant), never a halt.
   */
  test("one 401 on a claim backs off and claims again: the loop does not stop", async () => {
    let calls = 0;
    const slept: number[] = [];
    const handle = startAgentLoop({
      run: async () => {
        calls++;
        if (calls === 1) throw boardRefusal(401);
        return { status: "reported" };
      },
      backoffMs: 30_000,
      log: () => {},
      sleep: async (ms) => { slept.push(ms); },
    });
    let ended = false;
    void handle.done.finally(() => { ended = true; });
    for (let i = 0; i < 1_000 && calls < 3; i++) await Promise.resolve();
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(ended).toBe(false);
    await handle.stop();
    expect(slept[0]).toBe(30_000);
  });

  test("a 403 is backed off the same way", async () => {
    let calls = 0;
    const handle = startAgentLoop({
      run: async () => {
        calls++;
        if (calls === 1) throw boardRefusal(403);
        return { status: "idle" };
      },
      log: () => {},
      sleep: async () => {},
    });
    for (let i = 0; i < 1_000 && calls < 3; i++) await Promise.resolve();
    expect(calls).toBeGreaterThanOrEqual(3);
    await handle.stop();
    expect(calls).toBeGreaterThanOrEqual(3);
  });

  test("a burst of 401s backs off exponentially, says so once, surfaces after a threshold, and claims once the board accepts", async () => {
    let calls = 0;
    const slept: number[] = [];
    const lines: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const activity: Array<ReturnType<ReturnType<typeof startAgentLoop>["activity"]>> = [];
    const handle: ReturnType<typeof startAgentLoop> = startAgentLoop({
      run: async () => {
        calls++;
        if (calls <= 5) throw boardRefusal(401);
        return { status: "reported" };
      },
      backoffMs: 30_000,
      maxBackoffMs: 15 * 60_000,
      now: () => 1_000,
      log: (message, meta) => { if (message !== "cycle") lines.push({ message, ...(meta ? { meta } : {}) }); },
      sleep: async (ms) => { slept.push(ms); activity.push(handle.activity()); },
    });
    for (let i = 0; i < 1_000 && calls < 7; i++) await Promise.resolve();
    expect(calls).toBeGreaterThanOrEqual(7);
    await handle.stop();
    expect(slept.slice(0, 5)).toEqual([30_000, 60_000, 120_000, 240_000, 480_000]);
    // Said once (then once per interval with a count), not every cycle.
    const backoff = lines.filter((l) => l.message.startsWith("superpipeline refused this agent's credential"));
    expect(backoff).toHaveLength(1);
    expect(backoff[0]?.meta).toMatchObject({ status: 401, path: "/v1/boards/brd_x/claims", failures: 1 });
    // After the threshold, once per streak, at a level a person sees.
    const attention = lines.filter((l) => l.message.startsWith("needs attention"));
    expect(attention).toHaveLength(1);
    expect(attention[0]?.meta).toMatchObject({ status: 401, failures: 3 });
    expect(attention.map((l) => bridgeLogLevel(l.message, l.meta))).toEqual(["error"]);
    expect(backoff.map((l) => bridgeLogLevel(l.message, l.meta))).toEqual(["warn"]);
    // The streak is visible while it lasts and cleared by the first accepted cycle.
    expect(activity[4]?.authRefusals).toMatchObject({ count: 5, status: 401, since: 1_000 });
    expect(handle.activity().authRefusals).toBeUndefined();
  });

  test("a 500 still backs off and retries, because that one can come right", async () => {
    let calls = 0;
    const handle = startAgentLoop({
      run: async () => {
        calls++;
        if (calls >= 3) void handle.stop();
        throw new SuperpipelineApiError(500, "/v1/boards/brd_x/claims", null, "upstream exploded");
      },
      log: () => {},
      sleep: async () => {},
    });
    await handle.done;
    expect(calls).toBeGreaterThan(1);
  });
});

describe("a loop never ends silently", () => {
  test("a throw outside the cycle's run ends the loop with a named reason, never a rejection", async () => {
    const lines: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const handle = startAgentLoop({
      run: async () => ({ status: "idle" }),
      log: (message, meta) => { if (message !== "cycle") lines.push({ message, ...(meta ? { meta } : {}) }); },
      sleep: async () => { throw new TypeError("the timer broke"); },
    });
    const exit = await handle.done;
    expect(exit).toMatchObject({ reason: "threw", error: { errorClass: "TypeError", error: "the timer broke" } });
    expect(lines.some((l) => l.message.startsWith("halting: the loop ended on an unexpected error"))).toBe(true);
  });

  test("a stop says it was a stop", async () => {
    const handle = startAgentLoop({ run: async () => ({ status: "idle" }), sleep: noSleep });
    await handle.stop();
    expect(await handle.done).toEqual({ reason: "stopped" });
  });

  test("a foreign run says so", async () => {
    const handle = startAgentLoop({ run: async () => ({ status: "foreign-run", externalRunId: "run_1" }), sleep: noSleep });
    expect(await handle.done).toEqual({ reason: "foreign-run", run: "run_1" });
  });
});

describe("a cycle is not bounded, and that is deliberate", () => {
  /**
   * `runOnce` drives the claimed run to completion — session, prompt, activity stream,
   * heartbeats — so a legitimate cycle lasts as long as the agent's work, and `permissionWaitMs`
   * alone defaults to thirty minutes.
   *
   * A whole-cycle deadline was written on 2026-09-08 and reverted the same hour, because it
   * would have abandoned a running agent mid-task. What must be fast is the readiness probe,
   * and that is bounded in `dispatch.ts` where it is made. This test exists so the idea does
   * not come back.
   */
  test("a long cycle is left alone", async () => {
    let finished = false;
    const handle = startAgentLoop({
      run: async (): Promise<DispatchResult> => {
        await new Promise((r) => setTimeout(r, 120));
        finished = true;
        void handle.stop();
        return { status: "idle" } as DispatchResult;
      },
      log: () => {},
      sleep: async () => {},
    });
    await handle.done;
    expect(finished).toBe(true); // not cut short
  });
});

describe("bridgeLogLevel", () => {
  test("errors are not logged at info", () => {
    expect(bridgeLogLevel("halting: a run belonged to another agent", { run: "r" })).toBe("error");
    expect(bridgeLogLevel("a claim cycle threw", { error: "Error: x" })).toBe("warn");
    expect(bridgeLogLevel("cycle", { n: 1 })).toBe("info");
    expect(bridgeLogLevel("claiming")).toBe("info");
  });
});

/** A sleep that waits until its signal aborts, recording each wait's length. */
function wakeableSleep() {
  const waits: number[] = [];
  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      waits.push(ms);
      if (signal.aborted) return resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  return { waits, sleep };
}
function wakeSource() {
  let wake: (() => void) | null = null;
  let unsubscribed = false;
  return {
    subscribe: (fn: () => void) => {
      wake = fn;
      return () => {
        unsubscribed = true;
      };
    },
    fire: () => wake?.(),
    get unsubscribed() {
      return unsubscribed;
    },
  };
}
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/**
 * A board's `work.available` ends the idle poll early (`work-wake.ts`), so a fresh card is claimed
 * at once. The poll stays as the floor; backoffs are never cut short.
 */
describe("a wake ends the idle wait", () => {
  test("an idle loop claims again as soon as it is woken, not after the poll", async () => {
    const s = scripted();
    const w = wakeSource();
    const { sleep } = wakeableSleep();
    const loop = startAgentLoop({ run: s.run, sleep, pollMs: 60_000, wake: w.subscribe });
    await settle();
    expect(s.calls.length).toBe(1); // claimed once, now waiting out a minute-long poll
    w.fire();
    await settle();
    expect(s.calls.length).toBe(2);
    await loop.stop();
    expect(w.unsubscribed).toBe(true);
  });

  test("without a wake the loop waits out the poll", async () => {
    const s = scripted();
    const w = wakeSource();
    const { sleep } = wakeableSleep();
    const loop = startAgentLoop({ run: s.run, sleep, pollMs: 60_000, wake: w.subscribe });
    await settle();
    expect(s.calls.length).toBe(1);
    await loop.stop();
  });

  test("a wake during a backoff does not cut it short", async () => {
    const notReady: DispatchResult = { status: "not-ready", reason: "station offline" };
    const s = scripted(notReady);
    const w = wakeSource();
    const { sleep, waits } = wakeableSleep();
    const loop = startAgentLoop({ run: s.run, sleep, pollMs: 5, backoffMs: 30_000, wake: w.subscribe });
    await settle();
    expect(waits).toEqual([30_000]);
    w.fire();
    await settle();
    expect(s.calls.length).toBe(1);
    await loop.stop();
  });
});

/** Run the loop until `cycles` cycles have run, recording sleeps and log lines. */
async function drive(run: () => Promise<DispatchResult>, cycles: number) {
  let n = 0;
  const slept: number[] = [];
  const lines: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const loop = startAgentLoop({
    run: async () => { n++; return run(); },
    pollMs: 5_000,
    backoffMs: 30_000,
    now: () => 0,
    sleep: async (ms) => { slept.push(ms); },
    log: (message, meta) => { if (message !== "cycle") lines.push({ message, ...(meta ? { meta } : {}) }); },
  });
  while (n < cycles) await Promise.resolve();
  await loop.stop();
  return { slept, lines, cycles: n };
}

describe("a cycle that claims nothing says why, and never spins", () => {
  test("a refused plane grant names its reason once and backs off every cycle", async () => {
    const { slept, lines, cycles } = await drive(async () => { throw new BridgeCredentialRefused("claims.scope"); }, 5);
    expect(slept.slice(0, cycles - 1).every((ms) => ms === 30_000)).toBe(true);
    const refused = lines.filter((l) => l.message.startsWith("the agent's plane credential was refused"));
    expect(refused).toHaveLength(1);
    expect(refused[0]?.meta).toEqual({ reason: "claims.scope" });
    // Not the generic throw line, which carries the raw error every backoff.
    expect(lines.some((l) => l.message.startsWith("a claim cycle threw"))).toBe(false);
  });

  test("an unreported cycle is logged once with its reason and backs off: no tight loop", async () => {
    const parked = { status: "unreported", reason: "Checkpoint dispatch requires reconciliation" } as const;
    const { slept, lines, cycles } = await drive(async () => parked, 5);
    // A backoff after every cycle: before this, the next cycle began at once and nothing was logged.
    expect(slept.length).toBeGreaterThanOrEqual(cycles - 1);
    expect(slept.every((ms) => ms >= 30_000)).toBe(true);
    const logged = lines.filter((l) => l.message === "the cycle ended unreported; backing off");
    expect(logged).toHaveLength(1);
    expect(logged[0]?.meta).toMatchObject({ status: "unreported", reason: parked.reason });
  });

  // Staging: a checkpoint run longer than the hub's 60 s execute wait paid the 30 s fault backoff
  // on every card, with a warning. A run still going is re-read in seconds instead.
  test("a long checkpoint execute is re-read shortly: no fault backoff, no warning, and the streak stays clean", async () => {
    const running = { status: "unreported", attemptId: "attempt_1", reason: "Checkpoint dispatch requires reconciliation",
      recheckMs: 5_000 } as const;
    const parked = { status: "unreported", attemptId: "attempt_1", reason: "Checkpoint dispatch requires reconciliation" } as const;
    const script: DispatchResult[] = [running, running, { ...running, recheckMs: 60_000 }, { status: "reported" }, parked];
    let i = 0;
    const slept: number[] = [];
    const lines: string[] = [];
    const loop = startAgentLoop({
      run: async () => script[i++] ?? { status: "idle" },
      backoffMs: 30_000,
      log: (m) => lines.push(m),
      sleep: async (ms) => { slept.push(ms); },
    });
    while (i < script.length + 1) await Promise.resolve();
    await loop.stop();
    // Bounded: an overlong recheck is capped. A fault afterwards still starts from the base backoff.
    expect(slept.slice(0, 4)).toEqual([5_000, 5_000, 10_000, 30_000]);
    expect(lines.filter((m) => m === "the cycle ended unreported; backing off")).toHaveLength(1);
    expect(lines).toContain("the checkpoint task is still running; checking again shortly");
    expect(bridgeLogLevel("the checkpoint task is still running; checking again shortly", { recheckMs: 5_000 })).toBe("info");
  });

  test("the same attempt parked again backs off exponentially, to a ceiling, and resets", async () => {
    const parked = { status: "unreported", attemptId: "attempt_1", reason: "Checkpoint dispatch requires reconciliation" } as const;
    const script: DispatchResult[] = [...Array.from({ length: 8 }, () => parked), { status: "reported" }, parked];
    let i = 0;
    const slept: number[] = [];
    const loop = startAgentLoop({
      run: async () => script[i++] ?? { status: "idle" },
      backoffMs: 30_000,
      maxBackoffMs: 15 * 60_000,
      sleep: async (ms) => { slept.push(ms); },
    });
    while (i < script.length + 1) await Promise.resolve();
    await loop.stop();
    expect(slept.slice(0, 8)).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000, 900_000]);
    // Another outcome in between starts the next park from the base again.
    expect(slept[8]).toBe(30_000);
  });

  test("an idle cycle is recorded once per interval, not every poll", async () => {
    const { lines } = await drive(async () => ({ status: "idle" }), 5);
    expect(lines.filter((l) => l.message === "no claim this cycle: nothing to claim")).toHaveLength(1);
  });
});

describe("createQuietLog", () => {
  test("logs each key once, then again after the interval with what it suppressed", () => {
    let t = 0;
    const lines: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const quiet = createQuietLog((message, meta) => lines.push({ message, ...(meta ? { meta } : {}) }), { now: () => t, relogMs: 100 });
    quiet("a", "A");
    quiet("a", "A");
    quiet("b", "B");
    t = 150;
    quiet("a", "A");
    expect(lines).toEqual([{ message: "A", meta: {} }, { message: "B", meta: {} }, { message: "A", meta: { suppressed: 1 } }]);
  });
});

test("a cycle that throws names the error's class and redacted message, once per class per interval", async () => {
  let n = 0;
  const lines: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const loop = startAgentLoop({
    run: async () => { n++; throw new TypeError("fetch failed for Bearer abc"); },
    backoffMs: 30_000, now: () => 0, sleep: async () => {},
    log: (message, meta) => { if (message !== "cycle") lines.push({ message, ...(meta ? { meta } : {}) }); },
  });
  while (n < 4) await Promise.resolve();
  await loop.stop();
  expect(lines).toEqual([{ message: "a claim cycle threw; backing off",
    meta: { errorClass: "TypeError", error: "fetch failed for Bearer [redacted]" } }]);
});
