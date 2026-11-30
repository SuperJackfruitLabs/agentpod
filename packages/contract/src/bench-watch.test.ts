/**
 * The same bodies as the node's `internal/benchbridge` TestWatchFixtureParity
 * (`fixtures/bench-watch.json`): every valid body parses on both sides and every invalid one is
 * refused by both.
 */
import { expect, test } from "bun:test";
import type { z } from "zod";
import fixture from "./fixtures/bench-watch.json";
import {
  BENCH_UNWATCH_VERB, BENCH_WATCH_VERB, BenchUnwatchAdminReply, BenchUnwatchAdminRequest, BenchUnwatchReply, BenchUnwatchRequest,
  BenchWatchAdminReply, BenchWatchAdminRequest, BenchWatchReply, BenchWatchRequest, NodeCapability,
} from "./index";

const requests: Record<string, z.ZodTypeAny> = { [BENCH_WATCH_VERB]: BenchWatchRequest, [BENCH_UNWATCH_VERB]: BenchUnwatchRequest };
const replies: Record<string, z.ZodTypeAny> = { [BENCH_WATCH_VERB]: BenchWatchReply, [BENCH_UNWATCH_VERB]: BenchUnwatchReply };

const schemaFor = (table: Record<string, z.ZodTypeAny>, verb: string): z.ZodTypeAny => {
  const schema = table[verb];
  if (!schema) throw new Error(`no schema for ${verb}`);
  return schema;
};

test("the verbs are the node's", () => {
  expect([BENCH_WATCH_VERB, BENCH_UNWATCH_VERB]).toEqual(["bench.watch", "bench.unwatch"]);
  expect(NodeCapability.safeParse("bench.watch").success).toBe(true);
});

test("every valid request body parses", () => {
  expect(fixture.requests.valid.length).toBeGreaterThan(0);
  for (const c of fixture.requests.valid) expect(schemaFor(requests, c.verb).parse(c.params)).toEqual(c.params);
});

test("every invalid request body is refused", () => {
  expect(fixture.requests.invalid.length).toBeGreaterThan(0);
  for (const c of fixture.requests.invalid) {
    expect([c.name, schemaFor(requests, c.verb).safeParse(c.params).success]).toEqual([c.name, false]);
  }
});

test("every reply the node sends parses", () => {
  for (const c of fixture.replies.valid) expect(schemaFor(replies, c.verb).parse(c.body)).toEqual(c.body);
});

test("an issued reply needs its credential, a refusal its code", () => {
  expect(BenchWatchReply.safeParse({ state: "issued", grant_expires_at: "2026-11-29T20:00:00Z" }).success).toBe(false);
  expect(BenchWatchReply.safeParse({ state: "refused" }).success).toBe(false);
  expect(BenchWatchReply.safeParse({ state: "refused", code: "lease_held" }).success).toBe(false);
  expect(BenchUnwatchReply.safeParse({ state: "revoked" }).success).toBe(false);
});

test("the admin request defaults to eight hours and bounds them", () => {
  const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGNsaWVudC1rZXktZml4dHVyZQ";
  expect(BenchWatchAdminRequest.parse({ cardId: "card_ABC123", publicKey: key })).toEqual({ cardId: "card_ABC123", publicKey: key, hours: 8 });
  expect(BenchWatchAdminRequest.parse({ cardId: "card_ABC123", publicKey: key, hours: 24 }).hours).toBe(24);
  for (const hours of [0, 25, 1.5]) expect(BenchWatchAdminRequest.safeParse({ cardId: "card_ABC123", publicKey: key, hours }).success).toBe(false);
  expect(BenchWatchAdminRequest.safeParse({ cardId: "card_ABC123", publicKey: key, extra: 1 }).success).toBe(false);
  expect(BenchUnwatchAdminRequest.safeParse({ cardId: "card_ABC123" }).success).toBe(true);
  expect(BenchUnwatchAdminRequest.safeParse({ cardId: "card_x" }).success).toBe(false);
});

test("the admin replies carry the public material only", () => {
  const issued = BenchWatchReply.parse(fixture.replies.valid.find((c) => c.name === "issued")?.body);
  if (issued.state !== "issued") throw new Error("the issued fixture is not issued");
  const c = issued.credential;
  const reply = {
    certificate: c.certificate, user: c.user, address: c.address, hostKey: c.host_key, hostKeyFingerprint: c.host_key_fingerprint,
    workingDirectory: c.working_directory, validBefore: c.valid_before, grantId: c.grant_id, grantExpiresAt: issued.grant_expires_at, principal: c.principal,
  };
  expect(BenchWatchAdminReply.parse(reply)).toEqual(reply);
  expect(BenchWatchAdminReply.safeParse({ ...reply, leaseToken: "x" }).success).toBe(false);
  expect(BenchUnwatchAdminReply.parse({ removed: 2 })).toEqual({ removed: 2 });
  expect(BenchUnwatchAdminReply.safeParse({ removed: -1 }).success).toBe(false);
});
