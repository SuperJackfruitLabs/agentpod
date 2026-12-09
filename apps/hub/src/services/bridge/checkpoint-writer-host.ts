/**
 * Where a checks-only stage may check the card's work: the bench host that holds the card's workspace.
 *
 * The card's workspace is on the host of the card's latest attempt that pushed a checkpoint (one that
 * retained a completion, from any stage of any kind). A checks-only stage on another bench host, or a
 * card with no such attempt, is refused before anything is prepared: it never checks some other tree.
 * The bench host's node refuses again on its side when the card has no workspace there.
 */
import { and, desc, eq, isNotNull, ne, sql } from "drizzle-orm";
import { db } from "../../db/drizzle";
import { checkpointDispatches } from "../../db/schema/checkpoint-dispatch";
import { parseCheckpointJSON } from "./checkpoint-json";
import { parseCheckpointProfile } from "./checkpoint-profile";
import type { RetainedCheckpointAttempt } from "./checkpoint-ledger";

export interface WriterHostRefusal { code: "checks_only.no_writer" | "checks_only.other_host"; reason: string }

/** The bench host of the card's latest attempt that pushed a checkpoint, or undefined when it has none. Test seam. */
export type WriterHost = (attempt: RetainedCheckpointAttempt) => Promise<string | undefined>;

export const latestWriterHost: WriterHost = async (attempt) => {
  const [row] = await db.select({ profile: checkpointDispatches.profile }).from(checkpointDispatches)
    .where(and(eq(checkpointDispatches.tenantId, attempt.row.tenantId), eq(checkpointDispatches.boardId, attempt.row.boardId),
      sql`(${checkpointDispatches.claim}::jsonb ->> 'cardId') = ${attempt.claim.cardId}`,
      isNotNull(checkpointDispatches.completion), ne(checkpointDispatches.attemptId, attempt.row.attemptId)))
    .orderBy(desc(checkpointDispatches.createdAt)).limit(1);
  if (!row) return undefined;
  return parseCheckpointProfile(parseCheckpointJSON(new TextEncoder().encode(row.profile))).target.host_id;
};

/** Why a checks-only attempt may not be prepared here, or undefined when it may (or is not checks-only). */
export async function writerHostRefusal(attempt: RetainedCheckpointAttempt, writerHost: WriterHost = latestWriterHost):
  Promise<WriterHostRefusal | undefined> {
  if (attempt.request.task.checks_only !== true) return undefined;
  const host = await writerHost(attempt);
  if (host === undefined) return { code: "checks_only.no_writer", reason: "Checkpoint failed: this checks-only stage has no work to check: " +
    "no earlier stage pushed a checkpoint for this card. Nothing ran." };
  if (host !== attempt.profile.target.host_id) return { code: "checks_only.other_host", reason: "Checkpoint failed: this checks-only " +
    "stage runs on another bench host than the one holding the card's workspace, and it never checks anywhere else: put the " +
    "stage's bench node on the writer's bench host (fleet bench stage set --bench-node). Nothing ran." };
  return undefined;
}
