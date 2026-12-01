<script lang="ts">
  import "../app.css";
  import { onMount, onDestroy } from "svelte";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { connection, initConnection, startReachabilityProbe } from "$lib/stores/connection.svelte";
  import { auth, currentPlane, initAuth, signedOutElsewhere } from "$lib/stores/auth.svelte";
  import { autoSignIn, watchSession } from "$lib/auth/org-plane";
  import { loginPath, showConnecting } from "$lib/auth/route-gate";
  import { VibeRoot } from "@superjackfruit/vibekit";
  import { appearance } from "$lib/appearance.svelte";
  import AuthFrame from "$lib/components/brand/AuthFrame.svelte";
  import { startWidgetColours } from "$lib/utils/vk-colors";
  import { commandPalette } from "$lib/stores/command-palette.svelte";
  import { Toaster } from "$lib/components/ui/sonner";
  import * as Tooltip from "$lib/components/ui/tooltip";
  import AppShell from "$lib/components/shell/AppShell.svelte";
  import { onPaletteShortcut } from "$lib/components/shell/palette-shortcut";
  import { contextRailSlot } from "$lib/stores/context-rail.svelte";
  import CommandPalette from "$lib/components/command-palette.svelte";

  let { children } = $props();
  let isInitializing = $state(true);
  // An automatic sign-in is on its way to the plane: show the spinner, not the shell or /login.
  let autoSigningIn = $state(false);

  // Reactive current path (tracks SvelteKit client navigations — using
  // window.location.pathname imperatively goes stale across goto()).
  let currentPath = $derived(page.url.pathname);

  // Public routes that don't require authentication (no AppShell/BottomNav)
  // (/auth/callback is where the organization plane sends the browser back after sign-in.)
  const publicRoutes = ["/login", "/auth/callback"];

  // Derived: check if current route is public
  let isPublicRoute = $derived(publicRoutes.some(route => currentPath.startsWith(route)));

  // Derived: should we show the loading spinner?
  // Only show loading during initial app startup
  // Don't show loading during redirects (e.g., after logout) - just let the redirect happen
  // (and never mount a protected route signed out — see showConnecting)
  let shouldShowLoading = $derived(
    showConnecting({ isInitializing, autoSigningIn, isPublicRoute, isAuthenticated: auth.isAuthenticated }),
  );

  // Derived: should we show the AppShell with bottom navigation?
  // Hide on public routes (login) and show on all authenticated routes
  let showAppShell = $derived(!isPublicRoute && !shouldShowLoading);

  function handleGlobalKeydown(e: KeyboardEvent) {
    onPaletteShortcut(e, () => commandPalette.toggle());
  }

  let stopReachabilityProbe: (() => void) | undefined;
  let stopWidgetColours: (() => void) | undefined;
  let stopWatchingSession: (() => void) | undefined;

  onMount(async () => {
    // app.html painted the first frame from the same cookie; this keeps it current.
    appearance.init();
    // Code colours (Shiki variables) follow the vibe and theme from here on.
    stopWidgetColours = startWidgetColours();

    await initConnection(); // must run before initAuth — sets the auth client base URL
    await initAuth();
    isInitializing = false;

    // Keep connection.reachable honest for the whole session (shell banner).
    stopReachabilityProbe = startReachabilityProbe();
    // Refresh the plane token on wake / reconnect; follow another tab's sign-out.
    stopWatchingSession = watchSession(currentPlane, { onSignedOut: signedOutElsewhere });

    window.addEventListener("keydown", handleGlobalKeydown);
  });

  onDestroy(() => {
    appearance.dispose();
    stopWidgetColours?.();
    stopReachabilityProbe?.();
    stopWatchingSession?.();
    if (typeof window !== "undefined") {
      window.removeEventListener("keydown", handleGlobalKeydown);
    }
  });

  // Auth guard — redirect to login if we are not, or cannot be, authenticated.
  //
  // The second half is the point. `initAuth` returns early without setting
  // `isInitialized` when there is no auth client, and there is no auth client
  // exactly when `initConnection` could not reach a hub. So a visitor whose
  // hub is unreachable — or who has never configured one — used to fall
  // through this guard entirely and get the full shell, signed out, with
  // every pane reporting a failure. /login is also the connect-to-hub screen,
  // which is precisely where that person needs to be.
  $effect(() => {
    if (isInitializing || isPublicRoute) return;

    const definitelyNotAuthenticated = auth.isInitialized
      ? !auth.isAuthenticated
      : !connection.isConnected;

    if (definitelyNotAuthenticated) {
      // Under the plane, tokens are memory-only: a new tab, a reload or a 401 leaves none. Go
      // straight to authorize (silent while the plane's session is alive) rather than /login,
      // which is for after an explicit sign-out and for a sign-in that failed (autoSignIn says).
      // Both ways in come back to this address: a link into the console (a session from a chat
      // room) must land on that session after sign-in, not on the home page.
      const returnTo = `${page.url.pathname}${page.url.search}`;
      const started = autoSignIn(currentPlane(), returnTo, {
        onError: () => {
          autoSigningIn = false;
          goto(loginPath(returnTo));
        },
      });
      autoSigningIn = started;
      if (!started) goto(loginPath(returnTo));
    } else {
      autoSigningIn = false;
    }
  });
</script>

<!-- The person's vibe and theme (vibekit). data-vibe / data-theme live on <html>. -->
<VibeRoot vibe={appearance.value.vibe} theme={appearance.theme}>
<!-- Tooltip Provider - required for all Tooltip components -->
<Tooltip.Provider>
  <!-- Toast notifications - positioned to avoid bottom nav on mobile -->
  <Toaster richColors position="bottom-right" />

  <div class="min-h-screen bg-background text-foreground">
    {#if shouldShowLoading}
      <AuthFrame center>
        <div class="grid justify-items-center gap-3.5" role="status">
          <div class="ap-spin" aria-hidden="true"></div>
          <p class="ap-big">Connecting…</p>
        </div>
      </AuthFrame>
    {:else if showAppShell}
      <!-- Authenticated routes: wrap in AppShell with bottom navigation.
           The third column belongs to the route, which cannot pass a prop up
           to its own layout — it registers a snippet instead (see
           $lib/stores/context-rail). No registration, no column. -->
      <AppShell contextRail={contextRailSlot.snippet ?? undefined}>
        {@render children()}
      </AppShell>
    {:else}
      <!-- Public routes (login): render without AppShell -->
      {@render children()}
    {/if}
  </div>

  <CommandPalette />
</Tooltip.Provider>
</VibeRoot>
