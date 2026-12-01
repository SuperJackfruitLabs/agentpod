import { describe, expect, test } from "vitest";
import { loginPath, showConnecting } from "./route-gate";
import { RETURN_PARAM, resolveReturnTo } from "$lib/utils/return-to";

const base = { isInitializing: false, autoSigningIn: false, isPublicRoute: false, isAuthenticated: true };

test("a signed-in visitor gets the route", () => {
  expect(showConnecting(base)).toBe(false);
});

test("a protected route is not mounted before the session is re-established", () => {
  // initAuth has finished, signed out (full load, token memory-only); the guard's effect has not
  // started the silent sign-in yet. The route used to mount here and fire bare requests.
  expect(showConnecting({ ...base, isAuthenticated: false })).toBe(true);
});

test("still initialising or signing in silently: connecting", () => {
  expect(showConnecting({ ...base, isInitializing: true })).toBe(true);
  expect(showConnecting({ ...base, autoSigningIn: true })).toBe(true);
});

test("/login and /auth/callback render signed out", () => {
  expect(showConnecting({ ...base, isPublicRoute: true, isAuthenticated: false })).toBe(false);
});

describe("loginPath — /login that comes back to where the visitor was going", () => {
  test("a deep link (a session from a chat room) is carried as ?redirect=", () => {
    expect(loginPath("/sessions/acps_1")).toBe("/login?redirect=%2Fsessions%2Facps_1");
    expect(loginPath("/sessions/acps_1/transcript")).toBe("/login?redirect=%2Fsessions%2Facps_1%2Ftranscript");
  });

  test("the query string survives the trip", () => {
    expect(loginPath("/nodes/n1/stations/s1?tab=logs")).toBe(
      "/login?redirect=%2Fnodes%2Fn1%2Fstations%2Fs1%3Ftab%3Dlogs",
    );
  });

  test("home needs no return path", () => {
    expect(loginPath("/")).toBe("/login");
    expect(loginPath("")).toBe("/login");
  });

  test("what comes back out is what login's own allowlist accepts", () => {
    const path = "/sessions/acps_1/transcript";
    const raw = new URL(loginPath(path), "https://console.test").searchParams.get(RETURN_PARAM);
    expect(resolveReturnTo(raw, null, "https://console.test")).toBe(path);
  });
});
