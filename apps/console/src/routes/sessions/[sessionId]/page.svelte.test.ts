/**
 * The session page (/sessions/[sessionId]) — where a permission card in a chat room links.
 *
 * The address carries only the session id; the page asks the hub for the session in its station's
 * context, and the hub answers only the session's owner (404 for anyone else, an unknown id and a
 * malformed one alike). The page then shows the session on its station: the station's chat panel
 * attached to THIS session (status, a pending permission and its answer buttons), with links to the
 * transcript, the agent and its node.
 */
import { test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, waitFor, cleanup } from "@testing-library/svelte";
import type { AcpSessionContext, AcpSessionRow } from "@agentpod/contract";
import * as acp from "$lib/api/acp";
import { ApiError } from "$lib/api/http-error";

vi.mock("$app/navigation", () => ({ goto: vi.fn<(url: string, opts?: object) => Promise<void>>() }));
vi.mock("$app/state", () => ({
  page: { params: { sessionId: "acps_1" }, url: { pathname: "/sessions/acps_1" } },
}));
vi.mock("$lib/components/stations/chat/ChatPanel.svelte", async () =>
  (await import("$lib/test-utils/props-stub")).propsStub("ChatPanel"));

import { goto } from "$app/navigation";
import { stubProps } from "$lib/test-utils/props-stub";
import SessionPage from "./+page.svelte";

const session: AcpSessionRow = {
  id: "acps_1",
  stationId: "st_1",
  userId: "u1",
  mode: "ask",
  status: "waiting",
  endedReason: null,
  title: "Tidy the README",
  createdAt: "2026-12-01T10:00:00.000Z",
  lastEventAt: "2026-12-01T10:05:00.000Z",
};

const context: AcpSessionContext = {
  session,
  station: { id: "st_1", name: "Docs agent", harness: "claude-code", nodeId: "node_1", capabilities: ["acp"] },
  node: { id: "node_1", name: "Test node" },
};

/** What the page handed the (stubbed) chat panel. */
function panelProps(): Record<string, unknown> {
  const props = stubProps.get("ChatPanel");
  if (!props) throw new Error("the chat panel was not mounted");
  return props;
}
const isCallback = (f: unknown): f is (id: string | null) => void => typeof f === "function";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.mocked(goto).mockClear();
  stubProps.clear();
});
afterEach(() => cleanup());

test("asks the hub for the session named in the address", async () => {
  const spy = vi.spyOn(acp, "getAcpSessionContext").mockResolvedValue(context);
  render(SessionPage);
  await waitFor(() => expect(spy).toHaveBeenCalledWith("acps_1"));
});

test("shows the session on its station, with the way to the transcript, the agent and the node", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockResolvedValue(context);
  const u = render(SessionPage);

  await waitFor(() => expect(u.getByRole("heading", { name: "Tidy the README" })).toBeTruthy());
  expect(u.getByRole("link", { name: "Read the transcript" }).getAttribute("href")).toBe("/sessions/acps_1/transcript");
  expect(u.getByRole("link", { name: "Docs agent" }).getAttribute("href")).toBe("/nodes/node_1/stations/st_1");
  expect(u.getByRole("link", { name: "Test node" }).getAttribute("href")).toBe("/nodes/node_1");
});

test("the station's chat panel is attached to THIS session (its status, permission and answers)", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockResolvedValue(context);
  const u = render(SessionPage);

  await waitFor(() => expect(u.container.querySelector('[data-stub="ChatPanel"]')).toBeTruthy());
  const props = panelProps();
  expect(props.stationId).toBe("st_1");
  expect(props.session).toEqual(session);
  expect(typeof props.onSessionChange).toBe("function");
});

test("moving to another session in the panel moves the address with it, without a history entry", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockResolvedValue(context);
  const u = render(SessionPage);
  await waitFor(() => expect(u.container.querySelector('[data-stub="ChatPanel"]')).toBeTruthy());
  const onSessionChange = panelProps().onSessionChange;
  if (!isCallback(onSessionChange)) throw new Error("no onSessionChange");

  onSessionChange(null);
  onSessionChange("acps_1");
  expect(goto).not.toHaveBeenCalled();

  onSessionChange("acps_2");
  expect(goto).toHaveBeenCalledWith("/sessions/acps_2", expect.objectContaining({ replaceState: true }));
});

test("a 404 says only that there is no session here to open, and mounts no panel", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockRejectedValue(new ApiError("Not found", { status: 404, detail: "GET /api/acp/sessions/acps_1 → 404" }));
  const u = render(SessionPage);

  await waitFor(() => expect(u.getByTestId("session-not-found")).toBeTruthy());
  expect(u.getByTestId("session-not-found").textContent).toContain("No session you can open");
  expect(u.container.querySelector('[data-stub="ChatPanel"]')).toBeNull();
});

test("any other failure is an error with a retry, not a 'not found'", async () => {
  const spy = vi
    .spyOn(acp, "getAcpSessionContext")
    .mockRejectedValueOnce(new ApiError("Couldn't reach the hub.", { status: null, detail: "GET /api/acp/sessions/acps_1" }))
    .mockResolvedValueOnce(context);
  const u = render(SessionPage);

  await waitFor(() => expect(u.getByRole("alert").textContent).toContain("Couldn't reach the hub."));
  expect(u.queryByTestId("session-not-found")).toBeNull();
  u.getByRole("button", { name: "Retry" }).click();
  await waitFor(() => expect(u.getByRole("heading", { name: "Tidy the README" })).toBeTruthy());
  expect(spy).toHaveBeenCalledTimes(2);
});

test("a session whose agent has been removed still opens: its facts and transcript, no panel", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockResolvedValue({
    session: { ...session, status: "ended", endedReason: "Station removed." },
    station: null,
    node: null,
  });
  const u = render(SessionPage);

  await waitFor(() => expect(u.getByTestId("session-station-gone")).toBeTruthy());
  expect(u.getByRole("link", { name: "Read the transcript" }).getAttribute("href")).toBe("/sessions/acps_1/transcript");
  expect(u.container.querySelector('[data-stub="ChatPanel"]')).toBeNull();
});

test("an untitled session gets a name rather than an empty heading", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockResolvedValue({ ...context, session: { ...session, title: null } });
  const u = render(SessionPage);
  await waitFor(() => expect(u.getByRole("heading", { name: "Untitled session" })).toBeTruthy());
});
