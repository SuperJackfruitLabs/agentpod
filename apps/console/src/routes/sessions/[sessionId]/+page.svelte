<script lang="ts">
  /**
   * One agent session, at an address of its own — where a permission card in a chat room links
   * (charter, 2026-12-01 "permission and turn cards link to the console").
   *
   * The address names only the session. The hub resolves its station and node after sign-in, and
   * only for the session's owner: anyone else, an unknown id and a malformed one all get the same
   * 404, so this page says only that there is no session here to open, never whose it is.
   *
   * The session is shown on its station, the way the station page shows it: the station's own chat
   * panel, attached to THIS session rather than the station's latest. That panel already carries
   * the live status, a pending permission with its answer buttons, the composer and the switcher.
   * When the panel moves to another session (the switcher, a new session, a resume), the address
   * follows it, replacing the entry rather than adding one.
   *
   * So the address changes two ways while this page stays mounted, and they are told apart:
   *  - The PANEL moved (`followPanel`). It is already on the new session, with its socket and the
   *    draft, so it is never torn down here: a lookup of the new session that fails keeps the
   *    previous details on screen with a warning, rather than replacing the panel with a 404.
   *  - Anything else moved it (a link, back/forward). The panel is still on the old session, so it
   *    is re-mounted on the new one (`panelSession` keys it): the header and the composer must
   *    never point at two different sessions.
   */
  import { untrack } from "svelte";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import type { AcpSessionContext, AcpSessionRow } from "@agentpod/contract";
  import { getAcpSessionContext } from "$lib/api/acp";
  import { ApiError } from "$lib/api/http-error";
  import ChatPanel from "$lib/components/stations/chat/ChatPanel.svelte";
  import { ACP_STATUS_TOKEN, sessionName } from "$lib/components/stations/chat/session-status";
  import PageHeader from "$lib/components/page-header.svelte";
  import { Button } from "$lib/components/ui/button";
  import { Skeleton } from "$lib/components/ui/skeleton";
  import { relativeTime } from "$lib/utils/relative-time";

  const sessionId = $derived(page.params.sessionId as string);

  let context = $state<AcpSessionContext | null>(null);
  let load = $state<"loading" | "loaded" | "notFound" | "error">("loading");
  let loadError = $state<string | null>(null);

  /** Bumped by Retry, so the same id can be asked for again. */
  let attempt = $state(0);

  /** The session the panel is mounted with (it reads it once, at mount). */
  let panelSession = $state<AcpSessionRow | null>(null);

  /** Bumped to re-mount the panel on `panelSession` (the `{#key}` below). */
  let panelMount = $state(0);

  /** The session the panel says it is on — its own word, from `onSessionChange`. */
  let panelOn: string | null = null;

  /** The id the panel itself moved to, set by `followPanel` just before it navigates there. */
  let followedId: string | null = null;

  /** Couldn't resolve the session the panel moved to: shown above the panel, which stays. */
  let followWarning = $state<string | null>(null);

  /** Resolve `id`, unless the page has moved on (`stale`) by the time the hub answers. */
  async function resolve(id: string, fromPanel: boolean, stale: () => boolean) {
    try {
      const c = await getAcpSessionContext(id);
      if (stale()) return;
      context = c;
      load = "loaded";
      followWarning = null;
      if (panelSession === null) {
        panelSession = c.session;
      } else if (!fromPanel && c.session.id !== panelOn) {
        // The address moved without the panel: put the panel on the session the page now names.
        panelSession = c.session;
        panelMount += 1;
      }
    } catch (e) {
      if (stale()) return;
      const message = e instanceof Error ? e.message : "Couldn't load this session.";
      if (fromPanel && context) {
        // The panel is on the new session already; losing its details is no reason to lose it.
        followWarning = `Couldn't load this session's details: ${message}`;
        return;
      }
      context = null;
      panelSession = null;
      if (e instanceof ApiError && e.status === 404) {
        load = "notFound";
      } else {
        load = "error";
        loadError = message;
      }
    }
  }

  $effect(() => {
    const id = sessionId;
    void attempt;
    let stale = false;
    const fromPanel = id === followedId;
    if (fromPanel) followedId = null;
    untrack(() => {
      if (!context) load = "loading";
    });
    void resolve(id, fromPanel, () => stale);
    return () => {
      stale = true;
    };
  });

  function retry() {
    load = "loading";
    loadError = null;
    attempt += 1;
  }

  /** The panel moved to another session: keep the address on what is on screen. */
  function followPanel(id: string | null) {
    if (id === null) return;
    panelOn = id;
    if (id === sessionId) return;
    followedId = id;
    void goto(`/sessions/${encodeURIComponent(id)}`, { replaceState: true, noScroll: true, keepFocus: true });
  }

  const session = $derived(context?.session ?? null);
  const station = $derived(context?.station ?? null);
  const node = $derived(context?.node ?? null);
  const title = $derived(session ? sessionName(session, "Untitled session") : "Session");
  const hasChat = $derived(station?.capabilities.includes("acp") ?? false);
  const stationHref = $derived(station ? `/nodes/${encodeURIComponent(station.nodeId)}/stations/${encodeURIComponent(station.id)}` : null);
  const transcriptHref = $derived(`/sessions/${encodeURIComponent(sessionId)}/transcript`);
</script>

<svelte:head>
  <title>{title} · AgentPod</title>
</svelte:head>

<div class="flex min-h-0 flex-1 flex-col" data-testid="session-page">
  {#if load === "notFound"}
    <PageHeader title="Session" />
    <div class="ap-page px-4 py-4 sm:px-6">
      <div
        class="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed py-16 text-center"
        data-testid="session-not-found"
      >
        <p class="text-sm font-medium">No session you can open here</p>
        <p class="max-w-sm text-sm text-muted-foreground">
          A session opens only for the person who started it, signed in to the same workspace.
        </p>
        <Button href="/" variant="outline" size="sm">Go to the console</Button>
      </div>
    </div>
  {:else if load === "error"}
    <PageHeader title="Session" />
    <div class="ap-page px-4 py-4 sm:px-6">
      <div class="ap-alert" role="alert">
        <p class="text-sm text-status-error">{loadError}</p>
        <Button variant="outline" size="sm" onclick={retry}>Retry</Button>
      </div>
    </div>
  {:else if session}
    <PageHeader
      {title}
      subtitle={station ? `${station.name}${node ? ` on ${node.name}` : ""}` : "Agent removed"}
      status={hasChat ? undefined : { label: session.status, variant: ACP_STATUS_TOKEN[session.status] ?? "unknown" }}
    />

    <div class="flex min-h-0 flex-1 flex-col gap-3 px-4 py-4 sm:px-6">
      <nav class="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 text-sm" aria-label="This session">
        {#if station && stationHref}
          <span class="text-muted-foreground">Agent <a class="ap-link" href={stationHref}>{station.name}</a></span>
          {#if node}
            <span class="text-muted-foreground">Node <a class="ap-link" href="/nodes/{encodeURIComponent(node.id)}">{node.name}</a></span>
          {/if}
        {/if}
        <span class="text-muted-foreground">Started {relativeTime(session.createdAt)}</span>
        <span class="text-muted-foreground">Last activity {relativeTime(session.lastEventAt)}</span>
        <a class="ap-link" href={transcriptHref}>Read the transcript</a>
      </nav>

      {#if followWarning}
        <p class="ap-alert shrink-0 text-sm text-status-degraded" role="status" data-testid="session-follow-warning">
          {followWarning}
        </p>
      {/if}

      {#if station && hasChat && panelSession}
        <!-- Re-mounted only when something other than the panel moved the address to a session
             the panel is not on. The panel's own moves keep it mounted: remounting would drop its
             socket and the draft. -->
        {#key `${station.id}:${panelMount}`}
          <div class="min-h-0 flex-1">
            <ChatPanel stationId={station.id} session={panelSession} onSessionChange={followPanel} />
          </div>
        {/key}
      {:else}
        <div class="rounded-lg border border-dashed p-6 text-sm text-muted-foreground" data-testid="session-station-gone">
          {#if station}
            {station.name} no longer takes agent sessions, so this one can only be read.
          {:else}
            The agent this session ran on has been removed. Its transcript is still here to read.
          {/if}
          {#if session.endedReason}
            <p class="mt-2">{session.endedReason}</p>
          {/if}
        </div>
      {/if}
    </div>
  {:else}
    <PageHeader title="Session" />
    <div class="flex flex-col gap-3 px-4 py-4 sm:px-6" aria-busy="true">
      <span class="sr-only">Loading this session…</span>
      <Skeleton class="h-6 w-64 rounded-lg" />
      <Skeleton class="h-[320px] w-full rounded-lg" />
    </div>
  {/if}
</div>
