import { describe, expect, test } from "vitest";
import type { AcpEvent } from "@agentpod/contract";
import { readTranscript } from "./transcript-view";

const ev = (seq: number, type: AcpEvent["type"], payload: unknown): AcpEvent => ({
  sessionId: "s1", seq, type, payload, createdAt: "2026-12-01T10:00:00.000Z",
});
const chunk = (seq: number, text: string) =>
  ev(seq, "agent-update", { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

describe("readTranscript — stored events, folded the way the chat panel folds them", () => {
  test("a whole turn: prompt, reply, every tool call, the permission and its answer", () => {
    const tools = Array.from({ length: 25 }, (_, i) =>
      ev(10 + i, "agent-update", { sessionUpdate: "tool_call", toolCallId: `t${i}`, title: `step ${i}`, status: "completed" }),
    );
    const view = readTranscript([
      ev(1, "user-prompt", { text: "Tidy the README" }),
      chunk(2, "On it."),
      ...tools,
      ev(40, "permission-request", { toolCall: { toolCallId: "p1", title: "edit README.md" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] }),
      ev(41, "permission-answer", { requestSeq: 40, optionId: "allow" }),
    ]);
    expect(view.items.map((i) => i.kind)).toEqual(["user", "assistant", ...tools.map(() => "tool"), "permission"]);
    // More than the 20 a turn card lists: the transcript is the whole of it.
    expect(view.toolCalls).toBe(25);
    expect(view.pendingPermissions).toBe(0);
  });

  test("nothing is left streaming: a transcript is read, not watched", () => {
    const view = readTranscript([ev(1, "user-prompt", { text: "hi" }), chunk(2, "hel"), chunk(3, "lo")]);
    const last = view.items.at(-1);
    expect(last).toMatchObject({ kind: "assistant", text: "hello", streaming: false });
  });

  test("an unanswered permission is counted as pending", () => {
    const view = readTranscript([
      ev(1, "permission-request", { toolCall: { toolCallId: "p1", title: "rm -rf build" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] }),
    ]);
    expect(view.pendingPermissions).toBe(1);
  });

  test("what the agent said before the first prompt is the preamble, not the conversation", () => {
    const view = readTranscript([chunk(1, "harness v1.2 ready"), ev(2, "user-prompt", { text: "hi" })]);
    expect(view.preamble?.text).toContain("harness v1.2 ready");
    expect(view.items.map((i) => i.kind)).toEqual(["user"]);
  });

  test("no events, no items", () => {
    expect(readTranscript([])).toMatchObject({ items: [], toolCalls: 0, pendingPermissions: 0, preamble: null });
  });
});
