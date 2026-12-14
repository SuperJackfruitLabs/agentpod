/**
 * `OrgPlaneClient.accessGrants` (treaty's `listAccessGrants`, scope `access:read`): every answer is
 * held to the plane contract's response schema, requests are batched at the contract's 200, and
 * nothing ever carries the hub's credential into an error.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { installedDataDir } from "@superjackfruitlabs/treaty-contracts/node";
import { createOrgPlaneClient, OrgPlaneError } from "./client";
import { TEST_PLANE } from "./config";

type Cases = { valid: Record<string, unknown>; invalid: Array<{ why: string; body: unknown }> };
const planeCases: { operations: { listAccessGrants: { responses: Record<string, Cases> } } } = JSON.parse(
  readFileSync(join(installedDataDir(), "fixtures/http/accounts/plane.v1.cases.json"), "utf8"),
);
const okCases: Cases = planeCases.operations.listAccessGrants.responses["200"] ?? { valid: {}, invalid: [] };

type Seen = { url: string; auth: string | null };
function fake(respond: (principals: string[], s: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    const s: Seen = { url, auth: new Headers(init.headers).get("authorization") };
    seen.push(s);
    return respond(new URL(url).searchParams.getAll("principal"), s);
  };
  return { seen, client: createOrgPlaneClient({ url: TEST_PLANE.url, credential: TEST_PLANE.serviceCredential, fetch }) };
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const prn = (n: number) => `prn_${n.toString(16).padStart(20, "0")}`;
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object";
/** The principal names a body lists, skipping anything that is not one. */
const principalsOf = (body: unknown): string[] => {
  const list: unknown[] = isObject(body) && Array.isArray(body.principals) ? body.principals : [];
  return list.flatMap((p) => (isObject(p) && typeof p.principal === "string" ? [p.principal] : []));
};
const entry = (principal: string) => ({ principal, status: "active", accounts: {}, grants: [] });
const answer = (principals: string[], policyVersion: number | null = 7, generatedAt = "2026-12-13T09:30:00Z") => ({
  policyVersion,
  generatedAt,
  principals: principals.map(entry),
});

describe("accessGrants", () => {
  test("asks GET /api/access/grants with one repeated principal parameter and the hub's svc_ credential", async () => {
    const { seen, client } = fake((p) => json(200, answer(p)));
    const got = await client.accessGrants([prn(1), prn(2)]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`https://accounts.test/api/access/grants?principal=${prn(1)}&principal=${prn(2)}`);
    expect(seen[0]?.auth).toBe("Bearer svc_0123456789abcdef0123:s3cret");
    expect(got.principals.map((p) => p.principal)).toEqual([prn(1), prn(2)]);
  });

  test("treaty carries valid and invalid 200 cases", () => {
    expect(Object.keys(okCases.valid).length).toBeGreaterThan(0);
    expect(okCases.invalid.length).toBeGreaterThan(0);
  });

  test.each(Object.entries(okCases.valid))("treaty's valid case parses: %s", async (_name, body) => {
    const asked = principalsOf(body);
    const { client } = fake(() => json(200, body));
    const got: unknown = await client.accessGrants(asked);
    expect(got).toEqual(body);
  });

  test.each(okCases.invalid.map((c) => [c.why, c.body] as const))("treaty's invalid case is refused: %s", async (_why, body) => {
    const asked = principalsOf(body).filter((p) => /^prn_[0-9a-f]{20}$/.test(p));
    const { client } = fake(() => json(200, body));
    const err = await client.accessGrants(asked.length ? asked : [prn(1)]).catch((e) => e);
    expect(err).toBeInstanceOf(OrgPlaneError);
    expect([err.status, err.code]).toEqual([200, "malformed_response"]);
  });

  test("an answer that names a principal that was not asked, or leaves one out, is refused", async () => {
    const extra = fake(() => json(200, answer([prn(1), prn(9)])));
    expect(await extra.client.accessGrants([prn(1)]).catch((e) => e.code)).toBe("malformed_response");
    const missing = fake(() => json(200, answer([prn(1)])));
    expect(await missing.client.accessGrants([prn(1), prn(2)]).catch((e) => e.code)).toBe("malformed_response");
  });

  test("a principal asked about twice is asked once", async () => {
    const { seen, client } = fake((p) => json(200, answer(p)));
    await client.accessGrants([prn(1), prn(1), prn(2)]);
    expect(new URL(String(seen[0]?.url)).searchParams.getAll("principal")).toEqual([prn(1), prn(2)]);
  });

  test("201 principals are two requests (200 then 1), merged in order", async () => {
    const ids = Array.from({ length: 201 }, (_, i) => prn(i));
    const { seen, client } = fake((p, s) => json(200, answer(p, 7, s === seen[0] ? "2026-12-13T09:30:00Z" : "2026-12-13T09:30:05Z")));
    const got = await client.accessGrants(ids);
    expect(seen.map((s) => new URL(s.url).searchParams.getAll("principal").length)).toEqual([200, 1]);
    expect(got.principals.map((p) => p.principal)).toEqual(ids);
    expect(got.policyVersion).toBe(7);
    expect(got.generatedAt).toBe("2026-12-13T09:30:00Z"); // the oldest: the merge is no fresher than its stalest part
  });

  test("batches that disagree on policyVersion throw rather than mix versions", async () => {
    const ids = Array.from({ length: 201 }, (_, i) => prn(i));
    let n = 0;
    const { client } = fake((p) => json(200, answer(p, n++ === 0 ? 7 : 8)));
    const err = await client.accessGrants(ids).catch((e) => e);
    expect(err).toBeInstanceOf(OrgPlaneError);
    expect(err.code).toBe("policy_version_changed");
  });

  test("batches with no policy (null) on both sides agree; null against a number does not", async () => {
    const ids = Array.from({ length: 201 }, (_, i) => prn(i));
    const both = fake((p) => json(200, answer(p, null)));
    expect((await both.client.accessGrants(ids)).policyVersion).toBeNull();
    let n = 0;
    const mixed = fake((p) => json(200, answer(p, n++ === 0 ? null : 3)));
    expect(await mixed.client.accessGrants(ids).catch((e) => e.code)).toBe("policy_version_changed");
  });

  test("no principals, or a malformed id, is refused before anything is sent", async () => {
    const { seen, client } = fake((p) => json(200, answer(p)));
    expect(await client.accessGrants([]).catch((e) => [e.status, e.code])).toEqual([400, "invalid_request"]);
    expect(await client.accessGrants(["not-a-principal"]).catch((e) => [e.status, e.code])).toEqual([400, "invalid_request"]);
    expect(seen).toEqual([]);
  });

  test.each([
    [400, "invalid_request"],
    [401, "invalid_credential"],
    [403, "insufficient_scope"],
    [423, "suspended"],
  ])("a %i answer is OrgPlaneError(%s)", async (status, code) => {
    const { client } = fake(() => json(status, { error: code }));
    const err = await client.accessGrants([prn(1)]).catch((e) => e);
    expect(err).toBeInstanceOf(OrgPlaneError);
    expect([err.status, err.code]).toEqual([status, code]);
  });

  test("a failure in the second batch fails the whole call: no partial answer", async () => {
    const ids = Array.from({ length: 201 }, (_, i) => prn(i));
    let n = 0;
    const { client } = fake((p) => (n++ === 0 ? json(200, answer(p)) : json(503, { error: "busy" })));
    expect(await client.accessGrants(ids).catch((e) => [e.status, e.code])).toEqual([503, "busy"]);
  });

  test("a redirect or a non-200 success throws, and no error carries the credential", async () => {
    const secret = TEST_PLANE.serviceCredential.secret;
    const outcomes: Array<() => Response> = [
      () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.test/x" } }),
      () => new Response(`<html>${secret}</html>`, { status: 502 }),
      () => json(204, null),
      () => json(200, { policyVersion: 1 }),
    ];
    for (const respond of outcomes) {
      const { client } = fake(() => respond());
      const err = await client.accessGrants([prn(1)]).catch((e) => e);
      expect(err).toBeInstanceOf(OrgPlaneError);
      expect(`${err.message} ${err.code} ${String(err.stack)}`).not.toContain(secret);
      expect(`${err.message} ${err.code}`).not.toContain("svc_0123456789abcdef0123");
    }
  });

  test("a network failure is unreachable and never leaks the credential", async () => {
    const client = createOrgPlaneClient({
      url: TEST_PLANE.url,
      credential: TEST_PLANE.serviceCredential,
      fetch: async (url, init) => {
        throw new Error(`connect failed: ${url} ${new Headers(init.headers).get("authorization")}`);
      },
    });
    const err = await client.accessGrants([prn(1)]).catch((e) => e);
    expect([err.status, err.code]).toEqual([0, "unreachable"]);
    expect(err.message).not.toContain("s3cret");
  });
});
