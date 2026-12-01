/**
 * A session's stored events, read as a transcript (`/sessions/[id]/transcript`).
 *
 * The same fold the chat panel runs over its socket (`foldEvent`, `splitPreamble` from the
 * contract), so the transcript page and the live panel can never tell the same session two ways.
 * The difference is only in how it is shown: nothing is streaming in a transcript you read.
 */
import { emptyTranscript, foldEvent, splitPreamble, type AcpEvent, type ChatItem, type SessionPreamble } from "@agentpod/contract";

export interface TranscriptReading {
  preamble: SessionPreamble | null;
  items: ChatItem[];
  /** Every tool call in the session — a turn card names at most 20 of a turn's. */
  toolCalls: number;
  /** Permission requests nobody has answered yet. */
  pendingPermissions: number;
}

export function readTranscript(events: AcpEvent[]): TranscriptReading {
  const folded = events.reduce(foldEvent, emptyTranscript());
  const { preamble, items } = splitPreamble(folded.items);
  const settled = items.map((it) =>
    (it.kind === "assistant" || it.kind === "reasoning") && it.streaming ? { ...it, streaming: false } : it,
  );
  return {
    preamble,
    items: settled,
    toolCalls: settled.filter((it) => it.kind === "tool").length,
    pendingPermissions: settled.filter((it) => it.kind === "permission" && !it.answer).length,
  };
}
