/**
 * The transcript page (/sessions/[sessionId]/transcript) — where a turn card in a chat room links.
 *
 * A turn card lists up to 20 of a turn's tool calls; this is all of it, folded the same way as the
 * station's chat panel, to read. Answering is the session page's: a pending permission here is
 * shown with a link there, never with buttons.
 */
import { test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, waitFor, cleanup } from "@testing-library/svelte";
import type { AcpEvent, AcpSessionContext } from "@agentpod/contract";
import * as acp from "$lib/api/acp";
import { ApiError } from "$lib/api/http-error";

vi.mock("$app/navigation", () => ({ goto: vi.fn<(url: string, opts?: object) => Promise<void>>() }));
vi.mock("$app/state", () => ({
  page: { params: { sessionId: "acps_1" }, url: { pathname: "/sessions/acps_1/transcript" } },
}));
// The streamdown-backed markdown renderer doesn't run reliably in jsdom.
vi.mock("$lib/components/stations/chat/Response.svelte", () =>
  import("$lib/components/stations/chat/response.stub.svelte"));

import TranscriptPage from "./+page.svelte";

const context: AcpSessionContext = {
  session: {
    id: "acps_1", stationId: "st_1", userId: "u1", mode: "ask", status: "waiting", endedReason: null,
    title: "Tidy the README", createdAt: "2026-12-01T10:00:00.000Z", lastEventAt: "2026-12-01T10:05:00.000Z",
  },
  station: { id: "st_1", name: "Docs agent", harness: "claude-code", nodeId: "node_1", capabilities: ["acp"] },
  node: { id: "node_1", name: "Test node" },
};

const ev = (seq: number, type: AcpEvent["type"], payload: unknown): AcpEvent => ({
  sessionId: "acps_1", seq, type, payload, createdAt: "2026-12-01T10:00:00.000Z",
});
const tools = Array.from({ length: 25 }, (_, i) =>
  ev(10 + i, "agent-update", { sessionUpdate: "tool_call", toolCallId: `t${i}`, title: `step ${i}`, status: "completed" }),
);
const events: AcpEvent[] = [
  ev(1, "user-prompt", { text: "Tidy the README" }),
  ev(2, "agent-update", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "On it." } }),
  ...tools,
  ev(40, "permission-request", {
    toolCall: { toolCallId: "p1", title: "edit README.md" },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
  }),
];

beforeEach(() => vi.restoreAllMocks());
afterEach(() => cleanup());

test("reads the whole session: the prompt, the reply and every tool call, not the first 20", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockResolvedValue(context);
  const read = vi.spyOn(acp, "readAcpSessionEvents").mockResolvedValue(events);
  const u = render(TranscriptPage);

  await waitFor(() => expect(u.getAllByText("Tidy the README").length).toBeGreaterThan(0));
  expect(read).toHaveBeenCalledWith("acps_1");
  expect(u.getByTestId("response-stub").textContent).toContain("On it.");
  for (let i = 0; i < 25; i++) expect(u.getByText(`step ${i}`)).toBeTruthy();
  expect(u.getByText("25 tool calls")).toBeTruthy();
});

test("a pending permission is shown, not offered: the answer is on the session page", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockResolvedValue(context);
  vi.spyOn(acp, "readAcpSessionEvents").mockResolvedValue(events);
  const u = render(TranscriptPage);

  await waitFor(() => expect(u.getByText("edit README.md")).toBeTruthy());
  expect(u.queryByRole("button", { name: "Allow" })).toBeNull();
  expect(u.getByRole("link", { name: "Answer it on the session page" }).getAttribute("href")).toBe("/sessions/acps_1");
});

test("links back to the session and to the agent", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockResolvedValue(context);
  vi.spyOn(acp, "readAcpSessionEvents").mockResolvedValue(events);
  const u = render(TranscriptPage);

  await waitFor(() => expect(u.getByRole("link", { name: "Open the session" })).toBeTruthy());
  expect(u.getByRole("link", { name: "Open the session" }).getAttribute("href")).toBe("/sessions/acps_1");
  expect(u.getByRole("link", { name: "Docs agent" }).getAttribute("href")).toBe("/nodes/node_1/stations/st_1");
});

test("a 404 says only that there is no session here to read", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockRejectedValue(new ApiError("Not found", { status: 404, detail: "GET → 404" }));
  vi.spyOn(acp, "readAcpSessionEvents").mockRejectedValue(new ApiError("Not found", { status: 404, detail: "GET → 404" }));
  const u = render(TranscriptPage);

  await waitFor(() => expect(u.getByTestId("session-not-found")).toBeTruthy());
  expect(u.queryByText("On it.")).toBeNull();
});

test("a session with nothing said yet says so", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockResolvedValue(context);
  vi.spyOn(acp, "readAcpSessionEvents").mockResolvedValue([]);
  const u = render(TranscriptPage);
  await waitFor(() => expect(u.getByText("Nothing has been said in this session yet.")).toBeTruthy());
});
