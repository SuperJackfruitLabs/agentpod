/**
 * What a checkpoint card shows on SuperPipeline's live stream while the bench works.
 *
 * The checkpoint path ran for minutes with nothing on the card. Each phase it commits now posts one
 * short activity through the same run verb ordinary dispatch uses (`client.activity`).
 *
 * - **Never part of the checkpoint's state.** An activity is posted after the phase it describes is
 *   committed, and a failure is logged and dropped: the ledger, the node and the settlement never
 *   wait on it, retry it or read it back.
 * - **Idempotent.** A phase is posted only by the pass whose compare-and-set committed it, so a
 *   restart, a lost race or a recovery pass does not post it again; within the process each
 *   attempt's event key is posted once.
 * - **Rate-limited.** A park is re-checked on every backoff; its activity is posted once per
 *   attempt, phase and reason, never once per re-check.
 */
import type { BenchCoordinatorCompletion } from "@agentpod/contract";
import type { BoardActivity } from "./coalesce";
import type { RetainedCheckpointAttempt } from "./checkpoint-ledger";
import type { SuperpipelineClient } from "./superpipeline";
import type { RunEndedReason } from "./checkpoint-run-ended";
import { noteCheckpoint } from "./checkpoint-log";

export type CheckpointActivityEvent = "prepared" | "running" | "completed" | "pushed" | "submitting" | "parked" | "failed" | "released"
  | "lease_held" | "stopped_saved" | "check_branch";

/**
 * The supported way to free a bench whose release SuperBench refused (SuperBench's leases and
 * `bench workspace` reference): an operator stop fences the run; on a SuperBench with discard, an operator
 * discard returns the tree to its last checkpoint and keeps what it removed. Otherwise a root renewal retires the stopped
 * token and issues its successor (a stopped token never launches again), a root run with the new token
 * fixes the tree and checkpoints (a successful run checkpoints and releases by default), then the lease is
 * released if it is still held, and the bench may be reclaimed. Nothing in the Hub or node does this:
 * the node never checkpoints interrupted work to make a release succeed.
 */
export const HELD_LEASE_OPERATOR_PATH = "`bench workspace stop_admin <key>`, then, on a SuperBench with discard, " +
  "`bench workspace discard_admin <key>` (it keeps what it removes; the node's next release then goes through), or else a root " +
  "`bench workspace renew_admin --state <benchd state> --data <benchd data> <key>`, then a root " +
  "`bench workspace run --holder <holder> <key> -- <fix>` with the renewed token (BENCH_LEASE_TOKEN) that commits or removes the stray " +
  "files and checkpoints, then `bench workspace release` " +
  "if `status` still shows the lease, and optionally `bench workspace reclaim <key>`";

/** The activity for an event, or undefined when there is nothing worth saying. Exported for tests. */
export function checkpointActivity(event: CheckpointActivityEvent, facts: {
  completion?: BenchCoordinatorCompletion; phase?: string; code?: string; reason?: string; benchKey?: string; message?: string;
  running?: boolean; ended?: RunEndedReason; outcome?: string | null; branch?: string;
} = {}): BoardActivity | undefined {
  const action = `checkpoint.${event}`;
  switch (event) {
    case "prepared": return { type: "action", action, body: "Checkpoint: the bench is prepared for this card." };
    case "running": return { type: "action", action, body: "Checkpoint: the task is running on the bench." };
    case "completed": return { type: "action", action, body: "Checkpoint: the bench run completed." };
    case "pushed": {
      const members = facts.completion?.service.checkpoints ?? [];
      if (members.length === 0) return undefined;
      const list = members.map((m) => `${m.name} ${m.task_ref.replace(/^refs\/heads\//, "")} @ ${m.commit}`).join(", ");
      return { type: "action", action, body: `Checkpoint pushed: ${list}.`,
        parameter: { commits: members.map((m) => ({ name: m.name, ref: m.task_ref, commit: m.commit })) } };
    }
    // The board ended the run (the card moved or was cancelled) after the bench had pushed this card's
    // work: the attempt is retired, and the card says where the work is. Nothing pushed, nothing said.
    // A person's move ends the run with outcome `moved` (`run.ended`); a run still working whose card
    // no longer names it is `run.unbound`. Both are the card moving.
    case "stopped_saved": {
      const members = facts.completion?.service.checkpoints ?? [];
      if (members.length === 0) return undefined;
      const moved = facts.ended === "run.unbound" || (facts.ended === "run.ended" && facts.outcome === "moved");
      const why = moved ? "the card moved" : "the card moved or its run was ended";
      const saved = members.map((m) => `${members.length > 1 ? `${m.name} ` : ""}${m.task_ref.replace(/^refs\/heads\//, "")} (${m.commit.slice(0, 7)})`).join(", ");
      return { type: "action", action: "checkpoint.stopped", body: `Run stopped because ${why}; partial work saved to ${saved}.`,
        parameter: { ended: facts.ended, commits: members.map((m) => ({ name: m.name, ref: m.task_ref, commit: m.commit })) } };
    }
    case "submitting": return { type: "action", action, body: "Checkpoint: submitting the result to the board." };
    // A definite node refusal, said before the board is told: the sentence is the run's failure reason.
    case "failed":
    case "released":
      return { type: "action", action, body: facts.reason ?? `Checkpoint ${event} (${facts.code ?? "refused"}).`,
        parameter: { phase: facts.phase, code: facts.code } };
    // SuperBench refused to release the card's bench lease (a dirty tree, for one). The node keeps
    // retrying, but the refusal does not clear itself: an operator must reconcile the bench.
    // A checks-only stage's copy: SuperBench pushed its branch to every repository, and a bench host
    // cannot delete a branch, so the card names it for whoever removes it.
    case "check_branch": return facts.branch ? { type: "action", action: "checkpoint.check_branch",
      body: `Checkpoint: this check works in its own copy of the card's workspace, whose branch ${facts.branch} SuperBench ` +
        "pushed to each repository. The forge keeps it after the copy is removed (a bench host cannot delete a branch): delete it " +
        "once the card no longer needs it.", parameter: { branch: facts.branch } } : undefined;
    case "lease_held": {
      const bench = facts.benchKey ? `bench ${facts.benchKey}` : "this card's bench";
      const said = facts.message ? ` ("${facts.message}")` : "";
      return { type: "action", action: "checkpoint.parked",
        body: `Checkpoint: ${bench} still holds this card's lease; SuperBench refused its release${said}. Operator action needed: ${HELD_LEASE_OPERATOR_PATH}.`,
        parameter: { phase: facts.phase, code: "lease_held", ...(facts.benchKey ? { benchKey: facts.benchKey } : {}) } };
    }
    case "parked": {
      // The run outlived the Hub's short execute wait (`NODE_CALL_TIMEOUT_MS.execute`) and is read
      // later with status. Nothing is wrong, so the card says it is still running, not why it parked.
      if (stillRunning(facts)) return { type: "action", action: "checkpoint.running",
        body: "Checkpoint: the task is still running on the bench; its result is checked again shortly.",
        parameter: { phase: facts.phase, waiting: true, ...(facts.reason ? { reason: facts.reason } : {}) } };
      const why = [facts.code, facts.reason].filter((part): part is string => !!part).join(", ");
      return { type: "action", action, body: `Checkpoint: waiting at ${facts.phase ?? "an unknown phase"}${why ? ` (${why})` : ""}; it is re-checked automatically.`,
        parameter: { phase: facts.phase, code: facts.code, ...(facts.reason ? { reason: facts.reason } : {}) } };
    }
  }
  return undefined;
}

/**
 * Whether a park only means the bench run is still going, at `execute_pending`: the Hub's wait on the
 * node ended (`node.call.timeout`), or the node's status is a bare `pending` (`running`: no detail, so
 * no held lease and no message from SuperBench). Every other park keeps its own words.
 */
export function stillRunning(facts: { phase?: string; code?: string; reason?: string; running?: boolean }): boolean {
  return facts.phase === "execute_pending" && facts.code === "uncertain" &&
    (facts.reason === "node.call.timeout" || facts.running === true && facts.reason === "node.state:pending");
}

const MAX_REMEMBERED = 4096;
let posted = new Set<string>();

/** Test seam: forget what was posted. */
export function resetCheckpointActivityForTests(): void { posted = new Set(); }

/**
 * Post one activity for this attempt, once per `key` within the process. Never throws and never
 * changes what the caller does next; a failure is named in the checkpoint log.
 */
export async function postCheckpointActivity(client: SuperpipelineClient, attempt: RetainedCheckpointAttempt,
  key: string, activity: BoardActivity | undefined): Promise<void> {
  if (!activity) return;
  const id = [attempt.row.tenantId, attempt.row.attemptId, key].join("\0");
  if (posted.has(id)) return;
  if (posted.size >= MAX_REMEMBERED) posted = new Set();
  posted.add(id);
  try { await client.activity(attempt.claim, activity); }
  catch (error) {
    noteCheckpoint("activity", "activity.post", { boardId: attempt.row.boardId, runId: attempt.claim.runId,
      attemptId: attempt.row.attemptId, action: activity.action }, error);
  }
}
