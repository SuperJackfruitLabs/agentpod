<script lang="ts">
  /**
   * A session's whole transcript, to read — where a turn card in a chat room links (charter,
   * 2026-12-01). A turn card lists up to 20 of a turn's tool calls; this is every one of them.
   *
   * The stored events come from the hub a page at a time (owner only; a 404 for anyone else, an
   * unknown id and a malformed one alike) and are folded exactly as the station's chat panel folds
   * its socket (`readTranscript`). Nothing here answers anything: a pending permission is shown with
   * a link to the session page, whose socket is what answers.
   */
  import { untrack } from "svelte";
  import { page } from "$app/state";
  import type { AcpSessionContext } from "@agentpod/contract";
  import { getAcpSessionContext, readAcpSessionEvents } from "$lib/api/acp";
  import { ApiError } from "$lib/api/http-error";
  import { readTranscript, type TranscriptReading } from "$lib/components/stations/chat/transcript-view";
  import { sessionName } from "$lib/components/stations/chat/session-status";
  import Response from "$lib/components/stations/chat/Response.svelte";
  import Reasoning from "$lib/components/stations/chat/Reasoning.svelte";
  import ToolCallCard from "$lib/components/stations/chat/ToolCallCard.svelte";
  import PermissionCard from "$lib/components/stations/chat/PermissionCard.svelte";
  import PageHeader from "$lib/components/page-header.svelte";
  import { Button } from "$lib/components/ui/button";
  import { Skeleton } from "$lib/components/ui/skeleton";
  import { cn } from "$lib/utils";
  import type { ChatItem } from "@agentpod/contract";

  const sessionId = $derived(page.params.sessionId as string);

  let context = $state<AcpSessionContext | null>(null);
  let reading = $state<TranscriptReading | null>(null);
  let load = $state<"loading" | "loaded" | "notFound" | "error">("loading");
  let loadError = $state<string | null>(null);
  let attempt = $state(0);

  /** Read `id`'s context and every stored event, unless the page has moved on by then. */
  async function resolve(id: string, stale: () => boolean) {
    try {
      const [c, events] = await Promise.all([getAcpSessionContext(id), readAcpSessionEvents(id)]);
      if (stale()) return;
      context = c;
      reading = readTranscript(events);
      load = "loaded";
    } catch (e) {
      if (stale()) return;
      context = null;
      reading = null;
      if (e instanceof ApiError && e.status === 404) {
        load = "notFound";
      } else {
        load = "error";
        loadError = e instanceof Error ? e.message : "Couldn't load this transcript.";
      }
    }
  }

  $effect(() => {
    const id = sessionId;
    void attempt;
    let stale = false;
    untrack(() => {
      if (!reading) load = "loading";
    });
    void resolve(id, () => stale);
    return () => {
      stale = true;
    };
  });

  function reload() {
    loadError = null;
    attempt += 1;
  }

  function keyOf(item: ChatItem): string {
    if (item.kind === "tool") return `tool:${item.toolCallId}`;
    if (item.kind === "permission") return `permission:${item.requestSeq}`;
    return `${item.kind}:${item.seq}`;
  }

  const session = $derived(context?.session ?? null);
  const station = $derived(context?.station ?? null);
  const title = $derived(session ? sessionName(session, "Untitled session") : "Transcript");
  const sessionHref = $derived(`/sessions/${encodeURIComponent(sessionId)}`);
  const stationHref = $derived(
    station ? `/nodes/${encodeURIComponent(station.nodeId)}/stations/${encodeURIComponent(station.id)}` : null,
  );
  const toolCount = $derived(reading ? `${reading.toolCalls} tool ${reading.toolCalls === 1 ? "call" : "calls"}` : "");
</script>

<svelte:head>
  <title>Transcript: {title} · AgentPod</title>
</svelte:head>

<PageHeader title={load === "loaded" ? title : "Transcript"} subtitle={load === "loaded" ? "Transcript" : undefined} />

<div class="ap-page px-4 py-4 sm:px-6" data-testid="transcript-page">
  {#if load === "notFound"}
    <div
      class="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed py-16 text-center"
      data-testid="session-not-found"
    >
      <p class="text-sm font-medium">No transcript you can read here</p>
      <p class="max-w-sm text-sm text-muted-foreground">
        A session's transcript opens only for the person who started it, signed in to the same workspace.
      </p>
      <Button href="/" variant="outline" size="sm">Go to the console</Button>
    </div>
  {:else if load === "error"}
    <div class="ap-alert" role="alert">
      <p class="text-sm text-status-error">{loadError}</p>
      <Button variant="outline" size="sm" onclick={reload}>Retry</Button>
    </div>
  {:else if load === "loaded" && reading && session}
    <nav class="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm" aria-label="This transcript">
      <a class="ap-link" href={sessionHref}>Open the session</a>
      {#if station && stationHref}
        <span class="text-muted-foreground">Agent <a class="ap-link" href={stationHref}>{station.name}</a></span>
      {:else}
        <span class="text-muted-foreground">The agent has been removed</span>
      {/if}
      <span class="text-muted-foreground">{toolCount}</span>
      {#if reading.pendingPermissions > 0}
        <span class="text-status-degraded">{reading.pendingPermissions} waiting for an answer</span>
      {/if}
      <Button variant="ghost" size="xs" onclick={reload}>Reload</Button>
    </nav>

    {#if reading.preamble}
      <details class="rounded-lg border p-3 text-sm text-muted-foreground">
        <summary class="cursor-pointer">{reading.preamble.summary}</summary>
        <pre class="mt-2 whitespace-pre-wrap break-words font-mono text-xs">{reading.preamble.text}</pre>
      </details>
    {/if}

    {#if reading.items.length === 0}
      <p class="text-sm text-muted-foreground">Nothing has been said in this session yet.</p>
    {:else}
      <ol class="flex flex-col gap-3" aria-label="Transcript">
        {#each reading.items as item (keyOf(item))}
          <li class="chat-item" data-kind={item.kind}>
            {#if item.kind === "user"}
              <div class="flex justify-end">
                <div class="ap-bubble t-body max-w-[85%] rounded-lg bg-primary/10 px-3 py-2 whitespace-pre-wrap break-words">
                  {item.text}
                </div>
              </div>
            {:else if item.kind === "assistant"}
              <Response text={item.text} streaming={false} />
            {:else if item.kind === "reasoning"}
              <Reasoning text={item.text} streaming={false} />
            {:else if item.kind === "tool"}
              <ToolCallCard {item} />
            {:else if item.kind === "permission"}
              <PermissionCard {item} answerHref={sessionHref} />
            {:else if item.kind === "notice"}
              <p class={cn("t-label text-center", item.level === "error" ? "text-status-error" : "text-muted-foreground")}>
                {item.text}
              </p>
            {/if}
          </li>
        {/each}
      </ol>
    {/if}
  {:else}
    <div class="flex flex-col gap-3" aria-busy="true">
      <span class="sr-only">Loading this transcript…</span>
      <Skeleton class="h-6 w-64 rounded-lg" />
      <Skeleton class="h-24 w-full rounded-lg" />
      <Skeleton class="h-24 w-full rounded-lg" />
    </div>
  {/if}
</div>

<style>
  .chat-item {
    content-visibility: auto;
    contain-intrinsic-size: auto 4rem;
  }
</style>
