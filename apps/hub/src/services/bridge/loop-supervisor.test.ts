/**
 * The supervisor: a loop that ends is logged and restarted unless its row went away, the watchdog,
 * and the status the roster list shows.
 *
 * Production, 2026-12-09: one 401 from the board on a claim ended an agent's loop, the supervisor
 * kept it registered as running, and nothing restarted it. A card reached its stage half an hour
 * later and was never claimed. These tests drive real `startAgentLoop` loops against a fake board.
 */
import { describe, expect, test } from "bun:test";

import type { DispatchResult } from "./dispatch";
import { startAgentLoop, type LoopHandle } from "./loop";
import { createLoopRegistry } from "./loop-supervisor";
import { bridgeLoopStatus } from "./loop-status";
import { reconcileRoster, type ReconcileState } from "./reconcile";
import type { BridgeAgentSecrets } from "./roster";
import { SuperpipelineClient, type Fetcher } from "./superpipeline";

const agent = (key: string, over: Partial<BridgeAgentSecrets> = {}): BridgeAgentSecrets => ({
  key,
  boardId: "brd_0a1b2c3d4e5f6a7b",
  stationId: `station_${key}`,
  hubUserId: "usr_1",
  mode: "full-auto",
  permissionWaitMs: null,
  maxConcurrency: null,
  profileKey: null,
  token: `spa_${key}`,
  mcpToken: null,
  revision: `rev-${key}-1`,
  updatedAt: new Date("2026-12-09T00:00:00Z"),
  ...over,
});

/** A board whose claims endpoint answers each scripted status in turn, then "nothing to claim". */
function fakeBoard(...statuses: number[]) {
  const claims: number[] = [];
  const fetch: Fetcher = async (url) => {
    if (!url.endsWith("/claims")) throw new Error(`unexpected ${url}`);
    const status = statuses[claims.length] ?? 200;
    claims.push(status);
    if (status === 200) return { status, ok: true, json: async () => ({ claimed: false }) };
    return { status, ok: false, json: async () => ({ error: { code: "UNAUTHORIZED", message: "a valid agent token is required" } }) };
  };
  const client = new SuperpipelineClient({ baseUrl: "https://board.invalid", boardId: "brd_0a1b2c3d4e5f6a7b", token: "spa_test", fetch });
  // The claim step of a cycle, alone: a claim that came back empty is idle.
  const run = async (): Promise<DispatchResult> => ((await client.claim()) ? { status: "reported" } : { status: "idle" });
  return { claims, run };
}

/** A sleep that waits no time but yields to timers, so a loop that never idles cannot starve the test. */
const yieldSleep = () => new Promise<void>((r) => setTimeout(r, 0));
const settle = async (n = 50) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};
const until = async (cond: () => boolean, ms = 2_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 1));
  }
};

describe("one 401 from the board (2026-12-09)", () => {
  test("the loop backs off and claims again once the board accepts: it never stops", async () => {
    const board = fakeBoard(401);
    const slept: number[] = [];
    const lines: string[] = [];
    const loop = startAgentLoop({ run: board.run, backoffMs: 30_000, log: (m) => lines.push(m), sleep: async (ms) => { slept.push(ms); await yieldSleep(); } });
    let ended = false;
    void loop.done.finally(() => { ended = true; });
    await until(() => board.claims.length >= 3);
    expect(ended).toBe(false);
    await loop.stop();
    expect(board.claims.slice(0, 3)).toEqual([401, 200, 200]);
    expect(slept[0]).toBe(30_000);
    expect(lines.some((l) => l.startsWith("halting"))).toBe(false);
  });

  test("a burst of 401s, then an accepting board: the agent claims again under the same supervisor", async () => {
    const board = fakeBoard(401, 401, 401, 401, 401);
    const lines: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const log = (message: string, meta?: Record<string, unknown>) => { if (message !== "cycle") lines.push({ message, ...(meta ? { meta } : {}) }); };
    let starts = 0;
    const handles: LoopHandle[] = [];
    const registry = createLoopRegistry({
      log,
      startLoop: () => {
        starts++;
        const handle = startAgentLoop({ run: board.run, log, sleep: yieldSleep });
        handles.push(handle);
        return handle;
      },
    });
    await reconcileRoster(registry, [agent("a")]);
    await until(() => board.claims.length >= 7);
    expect(starts).toBe(1);
    expect(handles.map((h) => h.activity().authRefusals)).toEqual([undefined]);
    expect(lines.filter((l) => l.message.startsWith("needs attention"))).toHaveLength(1);
    await registry.stopAll();
  });
});

/** A loop whose first instance throws outside its cycle's run (here, its sleep), and later ones idle. */
function flaky() {
  let starts = 0;
  const runs: number[] = [];
  const startLoop = () => {
    const instance = ++starts;
    return startAgentLoop({
      run: async () => { runs.push(instance); return { status: "idle" }; },
      log: () => {},
      sleep: async (_ms, signal) => {
        if (instance === 1) throw new TypeError("the timer broke");
        await new Promise<void>((r) => { if (signal.aborted) r(); else signal.addEventListener("abort", () => r(), { once: true }); });
      },
    });
  };
  return { startLoop, runs, get starts() { return starts; } };
}

describe("a loop that ends is restarted unless its row went away", () => {
  test("an unexpected throw inside a cycle is logged with the agent and reason, and the loop runs again", async () => {
    const f = flaky();
    const lines: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const state: ReconcileState = {};
    const registry = createLoopRegistry({ startLoop: f.startLoop, restartBaseMs: 5,
      log: (message, meta) => lines.push({ message, ...(meta ? { meta } : {}) }) });
    await reconcileRoster(registry, [agent("a")], { state });
    await settle();
    const ended = lines.find((l) => l.message.startsWith("the agent's loop ended"));
    expect(ended?.meta).toMatchObject({ agent: "a", reason: "threw", errorClass: "TypeError", restarts: 1, restartInMs: 5 });
    // Registered but ended: shown as restarting, and not started twice before its backoff.
    expect(bridgeLoopStatus("a")).toMatchObject({ state: "restarting", ended: { reason: "threw" }, restarts: 1 });
    await reconcileRoster(registry, [agent("a")], { state });
    expect(f.starts).toBe(1);
    await new Promise((r) => setTimeout(r, 20));
    await reconcileRoster(registry, [agent("a")], { state });
    expect(f.starts).toBe(2);
    await settle();
    expect(f.runs).toContain(2);
    expect(bridgeLoopStatus("a")).toMatchObject({ state: "claiming" });
    await registry.stopAll();
    expect(bridgeLoopStatus("a")).toBeUndefined();
  });

  test("an ended loop whose row was disabled meanwhile is not restarted", async () => {
    const f = flaky();
    const state: ReconcileState = {};
    const registry = createLoopRegistry({ startLoop: f.startLoop, restartBaseMs: 5, log: () => {} });
    await reconcileRoster(registry, [agent("a")], { state });
    await settle();
    await reconcileRoster(registry, [], { state });
    await new Promise((r) => setTimeout(r, 20));
    await reconcileRoster(registry, [], { state });
    expect(f.starts).toBe(1);
    expect(registry.keys()).toEqual([]);
  });

  test("an ended loop whose row was edited is rebuilt at once", async () => {
    const f = flaky();
    const state: ReconcileState = {};
    const registry = createLoopRegistry({ startLoop: f.startLoop, restartBaseMs: 60_000, log: () => {} });
    await reconcileRoster(registry, [agent("a")], { state });
    await settle();
    await reconcileRoster(registry, [agent("a", { revision: "rev-a-2" })], { state });
    expect(f.starts).toBe(2);
    await registry.stopAll();
  });

  test("restarts in a row back off exponentially; a foreign run waits the ceiling", async () => {
    const lines: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    let t = 0;
    const registry = createLoopRegistry({
      now: () => t,
      restartBaseMs: 10, restartMaxMs: 1_000,
      log: (message, meta) => lines.push({ message, ...(meta ? { meta } : {}) }),
      startLoop: (a) => startAgentLoop({
        run: async () => (a.key === "f" ? { status: "foreign-run", externalRunId: "run_1" } : { status: "idle" }),
        sleep: async () => { throw new Error("broken"); },
      }),
    });
    const state: ReconcileState = {};
    for (let i = 0; i < 3; i++) {
      await reconcileRoster(registry, [agent("a"), agent("f")], { state });
      await settle();
      await new Promise((r) => setTimeout(r, 2 ** i * 10 + 15));
    }
    const waits = (key: string) => lines.filter((l) => l.message.startsWith("the agent's loop ended") && l.meta?.agent === key).map((l) => l.meta?.restartInMs);
    expect(waits("a")).toEqual([10, 20, 40]);
    expect(waits("f")[0]).toBe(1_000);
    await registry.stopAll();
  });
});

describe("the watchdog", () => {
  test("a loop between cycles that has not cycled for far too long is restarted; a long cycle is only reported", async () => {
    let t = 0;
    const lines: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    let release!: () => void;
    let starts = 0;
    const registry = createLoopRegistry({
      now: () => t,
      overdueMs: 100, longCycleMs: 100, restartBaseMs: 1,
      log: (message, meta) => lines.push({ message, ...(meta ? { meta } : {}) }),
      startLoop: (a) => {
        starts++;
        return startAgentLoop({
          now: () => t,
          // "w" holds one long cycle; "s" sleeps forever between cycles (a wait that never ends).
          run: async () => {
            if (a.key === "w") await new Promise<void>((r) => (release = r));
            return { status: "idle" };
          },
          sleep: (_ms, signal) => new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true })),
        });
      },
    });
    await reconcileRoster(registry, [agent("w"), agent("s")]);
    await settle();
    t = 500;
    registry.watch();
    registry.watch();
    await settle();
    const long = lines.filter((l) => l.message.startsWith("the agent's loop has had one cycle in flight"));
    expect(long).toHaveLength(1);
    expect(long[0]?.meta).toMatchObject({ agent: "w" });
    expect(bridgeLoopStatus("w")).toMatchObject({ state: "claiming", cycleSince: new Date(0).toISOString() });
    const overdue = lines.filter((l) => l.message.startsWith("the agent's loop has not started a cycle"));
    expect(overdue.map((l) => l.meta?.agent)).toEqual(["s"]);
    expect(lines.find((l) => l.message.startsWith("the agent's loop ended"))?.meta).toMatchObject({ agent: "s", reason: "overdue" });
    await new Promise((r) => setTimeout(r, 10));
    await reconcileRoster(registry, [agent("w"), agent("s")]);
    expect(starts).toBe(3);
    release();
    await registry.stopAll();
  });
});

describe("the roster shows a loop's credential refusals", () => {
  test("after the threshold the row reads credential-refused, and claiming once accepted", async () => {
    const board = fakeBoard(401, 401, 401);
    let gate!: () => void;
    let held = false;
    const registry = createLoopRegistry({
      log: () => {},
      startLoop: () => startAgentLoop({
        run: board.run,
        // Hold the loop after its third refusal so the status can be read mid-streak.
        sleep: async () => {
          if (board.claims.length === 3 && !held) { held = true; await new Promise<void>((r) => (gate = r)); }
          await yieldSleep();
        },
      }),
    });
    await reconcileRoster(registry, [agent("r", { tenantId: "ten_1" })]);
    await until(() => held);
    expect(bridgeLoopStatus("ten_1/r")).toMatchObject({ state: "credential-refused", credentialRefusals: { count: 3, status: 401 } });
    gate();
    await until(() => board.claims.length >= 5);
    expect(bridgeLoopStatus("ten_1/r")).toMatchObject({ state: "claiming" });
    expect(bridgeLoopStatus("ten_1/r")?.credentialRefusals).toBeUndefined();
    await registry.stopAll();
  });
});
