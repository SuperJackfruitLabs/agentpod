/**
 * Reactive stand-in for $app/state's `page` whose route PARAMS can change under a mounted page —
 * what SvelteKit does when a navigation stays on the same route (`/sessions/a` → `/sessions/b`
 * reuses the page component). The plain stub in ./app-state.ts never notifies, so it cannot show
 * an `$effect` re-running on a new param.
 *
 *   vi.mock("$app/state", async () => ({ page: (await import("…/reactive-page-params.svelte")).page }));
 *   setRoute("/sessions/acps_2", { sessionId: "acps_2" });
 */

let pathname = $state("/");
let params = $state<Record<string, string>>({});

export const page = {
  get url() {
    return new URL(`http://localhost${pathname}`);
  },
  get params() {
    return params;
  },
  data: {},
  form: null,
  status: 200,
  error: null,
  route: { id: null },
};

/** Move the page to `path` with `next` as its params, as a same-route navigation would. */
export function setRoute(path: string, next: Record<string, string>): void {
  pathname = path;
  params = next;
}
