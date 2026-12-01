/**
 * A link into the console (`/sessions/<id>` from a chat room) is a FULL page load of a path no
 * file exists at. adapter-static writes only the fallback page for it, so Cloudflare Pages must be
 * told to serve that page for every path, with 200 — not a 404 page, and not a redirect, which
 * would lose the address the client router reads.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";

const root = resolve(__dirname, "../..");

test("Cloudflare Pages serves the SPA shell, with 200, for every path", () => {
  const rules = readFileSync(resolve(root, "static/_redirects"), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split(/\s+/));
  // The catch-all is the LAST rule: Pages takes the first match, so nothing after it would ever run.
  expect(rules.at(-1)).toEqual(["/*", "/index.html", "200"]);
});

test("the shell it serves is the adapter's own fallback page", () => {
  // Read as source: importing the config pulls the adapter's build-time deps into jsdom.
  const source = readFileSync(resolve(root, "svelte.config.js"), "utf8");
  expect(source).toMatch(/from "@sveltejs\/adapter-static"/);
  expect(source).toMatch(/fallback:\s*"index\.html"/);
});
