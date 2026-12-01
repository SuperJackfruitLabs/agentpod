/**
 * The session page across a change of address while it stays mounted — SvelteKit reuses the page
 * for `/sessions/a` → `/sessions/b`. Two ways that happens, and they must be told apart:
 *
 *  - The PANEL moved (its switcher, New session, Resume): the page follows it with a replaceState
 *    navigation. The panel is already on the new session, with its socket and the draft, so it
 *    must never be torn down — not even when resolving the new session's details fails.
 *  - Anything else moved the address (a link, back/forward): the panel is still on the OLD session,
 *    so it must be re-mounted on the new one, or the header would name one session while the
 *    composer sends into another.
 */
import { test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, waitFor, cleanup } from "@testing-library/svelte";
import { tick } from "svelte";
import type { AcpSessionContext, AcpSessionRow } from "@agentpod/contract";
import * as acp from "$lib/api/acp";
import { ApiError } from "$lib/api/http-error";

const mounts = vi.hoisted(() => [] as Array<{ session: unknown; onSessionChange: unknown }>);

vi.mock("$app/state", async () => ({ page: (await import("../../../mocks/reactive-page-params.svelte")).page }));
vi.mock("$app/navigation", async () => {
  const { setRoute } = await import("../../../mocks/reactive-page-params.svelte");
  return {
    // A same-route navigation: the params change under the mounted page.
    goto: vi.fn<(url: string, opts?: object) => Promise<void>>(async (url: string) => {
      setRoute(url, { sessionId: decodeURIComponent(url.split("/").pop() ?? "") });
    }),
  };
});
vi.mock("$lib/components/stations/chat/ChatPanel.svelte", async () => {
  const { propsStub } = await import("$lib/test-utils/props-stub");
  const stub = propsStub("ChatPanel").default;
  return {
    default: (anchor: never, props: Record<string, unknown>) => {
      // What the panel was mounted WITH: it reads `session` once, at mount.
      mounts.push({ session: props.session, onSessionChange: props.onSessionChange });
      return stub(anchor, props);
    },
  };
});

import { setRoute } from "../../../mocks/reactive-page-params.svelte";
import SessionPage from "./+page.svelte";

const row = (id: string, title: string): AcpSessionRow => ({
  id, stationId: "st_1", userId: "u1", mode: "ask", status: "idle", endedReason: null, title,
  createdAt: "2026-12-01T10:00:00.000Z", lastEventAt: "2026-12-01T10:05:00.000Z",
});
const ctx = (id: string, title: string): AcpSessionContext => ({
  session: row(id, title),
  station: { id: "st_1", name: "Docs agent", harness: "claude-code", nodeId: "node_1", capabilities: ["acp"] },
  node: { id: "node_1", name: "Test node" },
});

const isCallback = (f: unknown): f is (id: string | null) => void => typeof f === "function";
function panelSwitchesTo(id: string) {
  const cb = mounts.at(-1)?.onSessionChange;
  if (!isCallback(cb)) throw new Error("the chat panel was not mounted");
  cb(id);
}
const isRow = (v: unknown): v is AcpSessionRow => typeof v === "object" && v !== null && "id" in v;
const mountedOn = (i: number) => {
  const session = mounts[i]?.session;
  return isRow(session) ? session.id : undefined;
};

beforeEach(() => {
  vi.restoreAllMocks();
  mounts.length = 0;
  setRoute("/sessions/acps_1", { sessionId: "acps_1" });
});
afterEach(() => cleanup());

async function mountedOnFirst() {
  const u = render(SessionPage);
  await waitFor(() => expect(u.getByRole("heading", { name: "First" })).toBeTruthy());
  expect(mounts).toHaveLength(1);
  return u;
}

test("the panel moving to another session follows it without re-mounting the panel", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockImplementation(async (id) =>
    id === "acps_1" ? ctx("acps_1", "First") : ctx("acps_2", "Second"),
  );
  const u = await mountedOnFirst();

  panelSwitchesTo("acps_2");
  await waitFor(() => expect(u.getByRole("heading", { name: "Second" })).toBeTruthy());
  expect(mounts).toHaveLength(1);
  expect(u.queryByTestId("session-follow-warning")).toBeNull();
});

test("a failed lookup after the panel moved keeps the panel and says so, instead of a 404 page", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockImplementation(async (id) => {
    if (id === "acps_1") return ctx("acps_1", "First");
    throw new ApiError("Not found", { status: 404, detail: "GET → 404" });
  });
  const u = await mountedOnFirst();

  panelSwitchesTo("acps_2");
  await waitFor(() => expect(u.getByTestId("session-follow-warning")).toBeTruthy());
  expect(u.queryByTestId("session-not-found")).toBeNull();
  expect(u.container.querySelector('[data-stub="ChatPanel"]')).toBeTruthy();
  expect(mounts).toHaveLength(1);
});

test("a network failure after the panel moved also keeps the panel, with the warning", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockImplementation(async (id) => {
    if (id === "acps_1") return ctx("acps_1", "First");
    throw new ApiError("Couldn't reach the hub.", { status: null, detail: "GET" });
  });
  const u = await mountedOnFirst();

  panelSwitchesTo("acps_2");
  await waitFor(() => expect(u.getByTestId("session-follow-warning").textContent).toContain("Couldn't reach the hub."));
  expect(u.queryByRole("button", { name: "Retry" })).toBeNull(); // not the full-page error
  expect(mounts).toHaveLength(1);
});

test("an address changed by anything else re-mounts the panel on the new session", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockImplementation(async (id) =>
    id === "acps_1" ? ctx("acps_1", "First") : ctx("acps_3", "Third"),
  );
  const u = await mountedOnFirst();

  // A link or back/forward: the panel never asked for this.
  setRoute("/sessions/acps_3", { sessionId: "acps_3" });
  await waitFor(() => expect(u.getByRole("heading", { name: "Third" })).toBeTruthy());
  await tick();
  expect(mounts).toHaveLength(2);
  expect(mountedOn(1)).toBe("acps_3");
});

test("an address changed by anything else that 404s is the not-found page, as on first load", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockImplementation(async (id) => {
    if (id === "acps_1") return ctx("acps_1", "First");
    throw new ApiError("Not found", { status: 404, detail: "GET → 404" });
  });
  const u = await mountedOnFirst();

  setRoute("/sessions/acps_9", { sessionId: "acps_9" });
  await waitFor(() => expect(u.getByTestId("session-not-found")).toBeTruthy());
});

test("after the panel moved, a link back to the first session re-mounts the panel there", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockImplementation(async (id) =>
    id === "acps_1" ? ctx("acps_1", "First") : ctx("acps_2", "Second"),
  );
  const u = await mountedOnFirst();

  panelSwitchesTo("acps_2"); // the panel is on acps_2 now
  await waitFor(() => expect(u.getByRole("heading", { name: "Second" })).toBeTruthy());
  expect(mounts).toHaveLength(1);

  setRoute("/sessions/acps_1", { sessionId: "acps_1" }); // back, or a link: not the panel
  await waitFor(() => expect(u.getByRole("heading", { name: "First" })).toBeTruthy());
  await tick();
  expect(mounts).toHaveLength(2);
  expect(mountedOn(1)).toBe("acps_1");
});

test("an address that already names the panel's session does not re-mount it", async () => {
  vi.spyOn(acp, "getAcpSessionContext").mockImplementation(async (id) =>
    id === "acps_1" ? ctx("acps_1", "First") : ctx("acps_2", "Second"),
  );
  const u = await mountedOnFirst();
  panelSwitchesTo("acps_1"); // the panel reports where it is (it does on attach)

  setRoute("/sessions/acps_1", { sessionId: "acps_1" });
  await tick();
  await waitFor(() => expect(u.getByRole("heading", { name: "First" })).toBeTruthy());
  expect(mounts).toHaveLength(1);
});
