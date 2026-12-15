import { z } from "zod";

/**
 * Wire shapes for the `posture` capability — a live security read of a machine
 * running agent runtimes.
 *
 * Node-level, not station-level: credential files live in a user's home and a
 * listening socket belongs to a process, so one scan describes one machine.
 * Findings that DO belong to a station carry `station`, which is what lets the
 * console show a station its own problems without re-running anything.
 */

export const PostureStatus = z.enum(["pass", "fail", "unknown"]);
export type PostureStatus = z.infer<typeof PostureStatus>;

export const PostureSeverity = z.enum(["critical", "warning", "info"]);
export type PostureSeverity = z.infer<typeof PostureSeverity>;

/**
 * One observation about one thing.
 *
 * `check` is a stable id so reports can be diffed across runs, and `remedy` is
 * the exact command rather than general advice.
 *
 * `unknown` is deliberately not `pass`: a check that could not determine an
 * answer is reported honestly and excluded from grading, because grading on
 * ignorance is how a scanner earns distrust.
 */
export const PostureFinding = z.object({
  check: z.string().min(1),
  status: PostureStatus,
  severity: PostureSeverity,
  harness: z.string().min(1).optional(),
  /** Station key (e.g. `hermes:analyst-hazel`) for per-station findings. */
  station: z.string().min(1).optional(),
  title: z.string().min(1),
  detail: z.string(),
  path: z.string().min(1).optional(),
  remedy: z.string().min(1).optional(),
});
export type PostureFinding = z.infer<typeof PostureFinding>;

export const PostureReport = z.object({
  hostname: z.string(),
  stations: z.number().int().nonnegative(),
  findings: z.array(PostureFinding),
  /** A — nothing · B — info only · C — a warning · F — a critical. */
  grade: z.string().min(1),
});
export type PostureReport = z.infer<typeof PostureReport>;

// ─── Node capabilities ───────────────────────────────────────────────────────

/**
 * Capabilities of a NODE, as opposed to a station.
 *
 * Carried in the `hello` frame rather than a separate verb, which means they
 * refresh on every connect by construction — the staleness bug that station
 * capabilities needed an explicit fix for cannot occur here.
 */
// "frames.large": the node reads hub frames far past the websocket default of
// 32 KiB, so an ACP prompt carrying an image can be sent to it. A node without
// it drops its connection on such a frame — see the hub's promptSession.
// "turn.errors": the node listens on its turn-error intake socket and forwards
// what harness plugins report as `turn.error` frames (see gateway.ts).
// "fleet.reports": the node listens on its fleet socket and forwards what
// agent plugins report about their turns as `fleet.report` frames
// (see fleet-report.ts).
// "mcp.proxy": the node runs its loopback MCP proxy (apps/node-agent/internal/mcpproxy), so a
// session opened with `acp.open { mcpProxy }` may be given the hub's and Superlibrary's MCP servers.
// "mcp.proxy.manage": the node answers `mcp.proxy.status|set|rotate`, so which stations its proxy
// serves can be changed from the hub, without a restart (fleet mcp-proxy).
// "bench.registry.manage": the node answers `bench.registry.status|set|remove`, so its private
// coordinator registry can be written from the hub (fleet bench stage, fleet bench doctor).
// A capability missing here is filtered out of every hello frame, and the hub then treats every
// node as one that predates it; node-capabilities.test.ts reads the node's sources to catch that.
// "bench.reclaim": the node answers `bench.reclaim`, so the hub can clear a done, cancelled or dormant card's bench.
// "bench.remote.credential": the node serves a remote-v1 stage's `attach` and `finish`: it issues SSH certificates
// for the leases it holds on its bench host, so a remote agent can work in the bench (fleet bench stage --execution remote).
// "bench.remote.discard": the node serves a remote-v1 stage's `discard`: after the agent left a dirty tree past its
// retries, SuperBench returns the workspace to its last confirmed checkpoint and keeps what it removed.
// "bench.remote.checks-only": the node prepares a checks-only stage's own copy of the card's bench (SuperBench
// `recover` from the writer's last confirmed checkpoint) and settles the writer's checkpoint unchanged.
// "bench.registry.principal": a registry profile written through `bench.registry.set` may name its stage's agent
// principal (`principal_id`); the node passes it to benchd as `agent_principal` when benchd advertises that.
// "bench.remote.preflight": the station's node checks its Hermes for `fleet bench doctor` before a remote stage.
// "bench.watch": the node relays bench.watch|unwatch, a person's read-only watcher certificate for a card's bench (only with a bench registry pinned).
export const NodeCapability = z.enum(["posture", "frames.large", "turn.errors", "fleet.reports", "mcp.proxy", "mcp.proxy.manage",
  "bench.registry.manage", "bench.reclaim", "bench.remote.credential", "bench.remote.attach", "bench.remote.preflight", "bench.watch",
  "bench.remote.discard", "bench.remote.checks-only", "bench.registry.principal"]);
export type NodeCapability = z.infer<typeof NodeCapability>;

/**
 * Unknown entries are filtered rather than rejected, so an older hub keeps
 * working when a newer node advertises something it has never heard of.
 */
export const NodeCapabilityList = z
  .array(z.string())
  .transform((xs) => xs.filter((x): x is NodeCapability => NodeCapability.safeParse(x).success));
