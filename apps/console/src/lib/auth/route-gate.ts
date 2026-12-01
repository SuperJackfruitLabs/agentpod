/**
 * Whether the root layout shows the "Connecting…" screen instead of the route.
 *
 * A protected route is not mounted until someone is signed in. Under the plane a full page load
 * starts signed out (the token is memory-only) and the guard re-authorizes; mounting the route in
 * that window let its onMount fire bare hub requests (a node page stuck on "Couldn't reach the
 * hub") and let the admin guard send the person to /login (staging, 2026-10-22).
 */
export function showConnecting(s: {
  isInitializing: boolean;
  autoSigningIn: boolean;
  isPublicRoute: boolean;
  isAuthenticated: boolean;
}): boolean {
  if (s.isInitializing || s.autoSigningIn) return true;
  return !s.isPublicRoute && !s.isAuthenticated;
}

/**
 * `/login`, carrying where the visitor was going so it can send them back after sign-in.
 *
 * The silent sign-in already returns to the address it started from; this is for the other way
 * in, when the guard has to show `/login` (no plane, an explicit sign-out, a sign-in that failed).
 * Without it, a link into the console (a session from a chat room) signed the visitor in and then
 * dropped them on the home page. `/login` reads it back through `resolveReturnTo`, which only
 * accepts this console's own paths.
 */
export function loginPath(returnTo: string): string {
  if (!returnTo || returnTo === "/") return "/login";
  return `/login?redirect=${encodeURIComponent(returnTo)}`;
}
