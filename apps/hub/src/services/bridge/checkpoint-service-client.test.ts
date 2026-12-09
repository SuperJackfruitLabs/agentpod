import { expect, test } from "bun:test";
import { checkpointReceiptSchema } from "./checkpoint-settlement-data";
import { CheckpointSettlementRefusedError, createCheckpointServiceClient, FINAL_SETTLEMENT_REFUSALS } from "./checkpoint-service-client";
import { parseCheckpointProfile, requireCheckpointProfileClaim } from "./checkpoint-profile";
import { checkpointPolicyDigest, parsePendingCheckpointClaim } from "./checkpoint-claim";
import { checkpointDigest, canonicalCheckpoint } from "./checkpoint-json";
import { requireActiveSource, type CheckpointSource } from "./checkpoint-source";
import fixture from "./checkpoint-contract/claim.fixture.json";
import canonicals from "./checkpoint-contract/settlement-canonical.fixture.json";
import { fakePlaneJwks, signPlaneToken, TEST_ORG } from "../../../tests/helpers/fake-plane";
import { TEST_PLANE } from "../../auth/org-plane/config";
import { CheckpointRefused } from "./checkpoint-profile";
import { errorFacts, setCheckpointLogForTests } from "./checkpoint-log";
import { createQuietLog } from "./quiet-log";

function inputs() {
  const policy = { ...fixture.pending.policy, reporterPrincipalId: "prn_" + "a".repeat(20) };
  const claim = parsePendingCheckpointClaim({ ...fixture.pending, policy, policyDigest: checkpointPolicyDigest(policy) });
  const profile = parseCheckpointProfile({ version: "agentpod.checkpoint-profile.v1", organizationId: TEST_ORG,
    sourceTenantId: claim.tenantId, sourceOrigin: "https://pipeline.test", sourceAudience: "https://pipeline.test",
    reporterPrincipalId: policy.reporterPrincipalId, ownerPrincipalId: "prn_" + "b".repeat(20),
    occupantPrincipalId: "prn_" + "c".repeat(20), agentKey: "fixture", profileKey: "fixture", occupancyEpoch: 1,
    target: { tenant_id: "fleet_local_fixture", board_id: claim.boardId, agent_id: claim.agentId,
      station_id: "station_pilot01", node_id: policy.nodeId, host_id: "host_fixture", registry_sha256: "a".repeat(64),
      coordinator_implementation_sha256: "b".repeat(64), execution_mode: "linux-cgroup-v2", bench_protocol: "superbench.v2",
      worker_version: "agentpod.superbench-worker.v2", worker_sha256: "c".repeat(64) },
    repositories: [{ ...policy.repositories[0], repositorySHA256: "d".repeat(64), objectFormat: "sha1" }],
    checkpointRepository: "app" });
  const source: CheckpointSource = { binding: { boardId: claim.boardId, cardId: claim.cardId, stageKey: claim.stageKey,
    runId: claim.runId, leaseEpoch: claim.leaseEpoch, agentId: claim.agentId, stationId: profile.target.station_id,
    nodeId: profile.target.node_id, attemptId: "attempt_fixture" }, start: [{ name: "app", commit: "a".repeat(40) }],
    benchKey: "fixture", benchId: "b".repeat(32), requestId: "run_fixture", sourceRequestSha256: "c".repeat(64),
    workerContextSha256: "d".repeat(64) };
  const snapshot = { ...source, tenantId: claim.tenantId, policy, policyDigest: claim.policyDigest,
    status: "working", lastHeartbeatMs: Date.now() };
  return { profile, claim, source, snapshot };
}
async function harness(claims: Record<string, unknown> = {}) {
  const input = inputs(); const calls: Array<{ url: string; init?: RequestInit }> = [];
  const token = await signPlaneToken({ sub: input.profile.reporterPrincipalId, principalKind: "service",
    org: TEST_ORG, aud: input.profile.sourceAudience, ent: ["superpipeline"],
    scope: "checkpoints:read checkpoints:submit", ...claims });
  let response: () => Promise<Response> = async () => Response.json(input.snapshot);
  const client = createCheckpointServiceClient(input.profile, { plane: TEST_PLANE,
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (url === TEST_PLANE.url + "/api/token/service") return Response.json({ access_token: token, expires_in: 300 });
      if (url === TEST_PLANE.jwksUrl) return Response.json(await fakePlaneJwks());
      return response();
    } });
  return { ...input, client, calls, token, response(fn: () => Promise<Response>) { response = fn; } };
}

test("canonical whole reports and submissions match the proposed owner plain-data goldens", async () => {
  for (const vector of canonicals.cases) {
    expect(canonicalCheckpoint(vector.value)).toBe(vector.canonical);
    expect(await checkpointDigest(vector.value)).toBe(vector.sha256);
  }
});

test("server profile retains distinct local tenant IDs and joins exact policy repository pins", () => {
  const h = inputs(); requireCheckpointProfileClaim(h.profile, h.claim);
  expect(h.profile.target.tenant_id).not.toBe(h.profile.sourceTenantId);
  expect(Object.isFrozen(h.profile.repositories[0])).toBe(true);
  for (const changed of [{ sourceTenantId: "tnt_foreign" }, { organizationId: "org_bad" },
    { sourceOrigin: "https://pipeline.test/path" }, { sourceOrigin: "https://user:secret@pipeline.test" }]) {
    if ("sourceTenantId" in changed) expect(() => requireCheckpointProfileClaim(parseCheckpointProfile({ ...h.profile, ...changed }), h.claim)).toThrow();
    else expect(() => parseCheckpointProfile({ ...h.profile, ...changed })).toThrow();
  }
  const wrong = parseCheckpointProfile({ ...h.profile,
    repositories: [{ ...h.profile.repositories[0], repository: "foreign/repository" }] });
  expect(() => requireCheckpointProfileClaim(wrong, h.claim)).toThrow("authority");
});

test("real issuer signature and exact audience authorize a Hub-only source read", async () => {
  const h = await harness(); const result = await h.client.source(h.claim);
  requireActiveSource(result, h.source);
  const call = h.calls.find((value) => value.url.startsWith(h.profile.sourceOrigin));
  expect(call?.url).toBe(`${h.profile.sourceOrigin}/v1/boards/${h.claim.boardId}/runs/${h.claim.runId}/checkpoint-source`);
  expect(call?.init).toMatchObject({ redirect: "error", credentials: "omit", method: "GET" });
  expect(call?.init?.headers).toMatchObject({ authorization: `Bearer ${h.token}` });
  expect(JSON.stringify(result)).not.toContain(h.token);
  expect(JSON.stringify(result)).not.toContain(TEST_PLANE.serviceCredential.secret);
});

test.each([
  { principalKind: "agent" }, { sub: "prn_" + "f".repeat(20) }, { org: "org_" + "f".repeat(20) },
  { aud: "https://foreign.test" }, { scope: "runs:write" }, { ent: ["agentpod"] },
  { exp: 1 }, { act: { sub: "prn_" + "f".repeat(20) } },
])("foreign or insufficient verified reporter never reaches SuperPipeline: %j", async (claims) => {
  const h = await harness(claims);
  await expect(h.client.source(h.claim)).rejects.toThrow("authority");
  expect(h.calls.some((call) => call.url.startsWith(h.profile.sourceOrigin))).toBe(false);
});

test("admission checks the exact source digest and never returns a replaced receipt", async () => {
  const h = await harness();
  const receipt = { runId: h.claim.runId, leaseEpoch: h.claim.leaseEpoch,
    sourceDigest: await checkpointDigest(h.source), admittedAt: Date.now() };
  h.response(async () => Response.json(receipt));
  expect(await h.client.admit(h.claim, h.source)).toEqual(receipt);
  const sent = h.calls.find((call) => call.init?.method === "POST" && call.url.startsWith(h.profile.sourceOrigin));
  expect(sent?.init?.body).toBe(canonicalCheckpoint(h.source));
  h.response(async () => Response.json({ ...receipt, sourceDigest: "0".repeat(64) }));
  await expect(h.client.admit(h.claim, h.source)).rejects.toThrow("source");
});

test("an ended, stale or replaced source snapshot cannot authorize a new report", async () => {
  const h = await harness();
  expect(() => requireActiveSource({ ...h.snapshot, status: "ended" }, h.source)).toThrow("stale");
  expect(() => requireActiveSource({ ...h.snapshot, lastHeartbeatMs: 0 }, h.source)).toThrow("stale");
  expect(() => requireActiveSource({ ...h.snapshot, benchId: "f".repeat(32) }, h.source)).toThrow("stale");
  h.response(async () => Response.json({ ...h.snapshot, tenantId: "tnt_foreign" }));
  await expect(h.client.source(h.claim)).rejects.toThrow();
});

test("malformed, oversized and compressed source responses are closed refusals", async () => {
  const h = await harness();
  for (const reply of [new Response('{"status":"working","status":"ended"}'),
    new Response(" ".repeat(65537)), new Response("{}", { headers: { "content-encoding": "gzip" } }),
    Response.json({ ...h.snapshot, grant: "must-not-leak" })]) {
    h.response(async () => reply);
    await expect(h.client.source(h.claim)).rejects.toThrow();
  }
});

test("lost admission response is uncertain and never retried with a fresh request", async () => {
  const h = await harness(); h.response(async () => { throw new Error("private response capability"); });
  await expect(h.client.admit(h.claim, h.source)).rejects.toThrow("Checkpoint refused: uncertain");
  expect(h.calls.filter((call) => call.url.startsWith(h.profile.sourceOrigin))).toHaveLength(1);
});

async function settlementFixture(h: ReturnType<typeof inputs>) {
  const value = { version: "superpipeline.checkpoint-settlement.v1", checkpoint: {
    version: "superpipeline.run-checkpoint.v1", settlementId: "settlement_fixture", binding: h.source.binding,
    policyDigest: h.claim.policyDigest, disposition: "changed", start: h.source.start,
    checkpoint: { protocol: "superbench.v2", key: h.source.benchKey, benchId: h.source.benchId,
      requestId: h.source.requestId, generationId: "e".repeat(32), seal: "f".repeat(40), manifestSha256: "a".repeat(64),
      checkpointRepository: "app", members: [{ name: "app", provider: "forge", repository: "example/app",
        branch: "card/" + h.claim.cardId, objectFormat: "sha1", commit: "b".repeat(40) }] },
    execution: { id: "c".repeat(32), exitCode: 0 }, workerResultSha256: "d".repeat(64),
    sourceReceiptSha256: "e".repeat(64), sourceRequestSha256: h.source.sourceRequestSha256 },
    handoff: { summary: "untrusted child text" }, outcome: "pass" };
  const body = canonicalCheckpoint(value);
  const receipt = checkpointReceiptSchema.parse({ version: "superpipeline.run-checkpoint-receipt.v1", settlementId: value.checkpoint.settlementId,
    requestDigest: await checkpointDigest(value), reportDigest: await checkpointDigest(value.checkpoint),
    reportedBy: h.profile.reporterPrincipalId, runId: h.claim.runId, leaseEpoch: h.claim.leaseEpoch,
    recordedAt: "2026-11-16T00:00:00.000Z", checkpoint: value.checkpoint.checkpoint });
  return { body, receipt };
}
test("issuer-authenticated settlement retains exact whole body and reads the same raw historical receipt", async () => {
  const h = await harness(); const s = await settlementFixture(h);
  h.response(async () => Response.json(s.receipt));
  expect(await h.client.settle(h.claim, s.body)).toEqual(s.receipt);
  expect(await h.client.receipt(h.claim, s.body)).toEqual(s.receipt);
  const calls = h.calls.filter((call) => call.url.startsWith(h.profile.sourceOrigin));
  expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
    `/v1/boards/${h.claim.boardId}/runs/${h.claim.runId}/checkpoint-settlements`,
    `/v1/boards/${h.claim.boardId}/runs/${h.claim.runId}/checkpoint`]);
  expect(calls[0]?.init?.body).toBe(s.body);
  expect(calls[0]?.init?.method).toBe("POST"); expect(calls[1]?.init?.method).toBe("GET");
});
test.each(["CHECKPOINT_SETTLEMENT_DISABLED", "NOT_INITIALIZED", "unexpected"])("receipt 404 %s is not absence or readiness", async (code) => {
  const h = await harness(); const s = await settlementFixture(h);
  h.response(async () => Response.json({ error: { code } }, { status: 404 }));
  await expect(h.client.receipt(h.claim, s.body)).rejects.toThrow("unavailable");
});
test("only exact authenticated missing-receipt code means no receipt; lost POST never resends", async () => {
  const h = await harness(); const s = await settlementFixture(h);
  h.response(async () => Response.json({ error: { code: "CHECKPOINT_RECEIPT_MISSING" } }, { status: 404 }));
  expect(await h.client.receipt(h.claim, s.body)).toBeUndefined();
  let posts = 0; h.response(async () => { posts++; throw new Error("private transport detail"); });
  await expect(h.client.settle(h.claim, s.body)).rejects.toThrow("uncertain"); expect(posts).toBe(1);
});
test.each(["requestDigest", "reportDigest", "reportedBy"] as const)("foreign raw receipt %s is refused", async (field) => {
  const h = await harness(); const s = await settlementFixture(h);
  h.response(async () => Response.json({ ...s.receipt, [field]: field === "reportedBy" ? "prn_foreign001" : "f".repeat(64) }));
  await expect(h.client.settle(h.claim, s.body)).rejects.toThrow("source");
});

test("clients built per Node decision share one key set: the JWKS is fetched once, not per decision", async () => {
  const input = inputs();
  const token = await signPlaneToken({ sub: input.profile.reporterPrincipalId, principalKind: "service",
    org: TEST_ORG, aud: input.profile.sourceAudience, ent: ["superpipeline"], scope: "checkpoints:read checkpoints:submit" });
  let jwks = 0;
  const fetch = async (url: string) => {
    if (url === TEST_PLANE.url + "/api/token/service") return Response.json({ access_token: token, expires_in: 300 });
    if (url === TEST_PLANE.jwksUrl) { jwks++; return Response.json(await fakePlaneJwks()); }
    return Response.json(input.snapshot);
  };
  // The current-decision route builds a fresh client for every Node callback.
  for (let i = 0; i < 3; i++)
    requireActiveSource(await createCheckpointServiceClient(input.profile, { plane: TEST_PLANE, fetch }).source(input.claim), input.source);
  expect(jwks).toBe(1);
});

test("a settlement the board refuses with a 5xx is named: its status, its redacted body, and still uncertain", async () => {
  const lines: Array<Record<string, unknown> | undefined> = [];
  const restore = setCheckpointLogForTests(createQuietLog((_m, meta) => lines.push(meta), { now: () => 0 }));
  try {
    const h = await harness(); const s = await settlementFixture(h);
    let posts = 0;
    h.response(async () => { posts++; return Response.json({ error: { code: "INTERNAL", message: "db write failed for Bearer abc.def" } }, { status: 500 }); });
    const refused = await h.client.settle(h.claim, s.body).then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(CheckpointRefused);
    if (!(refused instanceof CheckpointRefused)) throw new Error("not refused");
    // Still a park the next cycle reconciles by receipt, never a resend from here.
    expect(refused.code).toBe("uncertain");
    expect(refused.reason).toBe("service.status:500");
    expect(posts).toBe(1);
    // What the orchestrator's park logs: the cause's class, status and body.
    const facts = errorFacts(refused.cause);
    expect(facts).toMatchObject({ errorClass: "CheckpointServiceStatusError", status: 500 });
    expect(facts.error).toContain("db write failed");
    expect(facts.error).not.toContain("abc.def");
    expect(lines).toContainEqual(expect.objectContaining({ site: "service", reason: "service.status", kind: "settlement", status: 500 }));
  } finally { restore(); }
});

test("an unauthorized source read names its status too", async () => {
  const h = await harness();
  h.response(async () => Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 }));
  const refused = await h.client.source(h.claim).then(() => undefined, (error: unknown) => error);
  expect(refused).toMatchObject({ code: "authority", reason: "service.status:403" });
});

// The same retained body gets the same refusal on every post (agentpod#972): the board's code decides.
test("a settlement the board refuses for the stage's rule is final: its code and message, posted once", async () => {
  const h = await harness(); const s = await settlementFixture(h);
  let posts = 0;
  h.response(async () => { posts++; return Response.json({ error: { code: "COMPLETION_REQUIRED",
    message: "the handoff is missing repro, observed" } }, { status: 409 }); });
  const refused = await h.client.settle(h.claim, s.body).then(() => undefined, (error: unknown) => error);
  expect(refused).toMatchObject({ code: "invalid", reason: "service.refused:COMPLETION_REQUIRED" });
  if (!(refused instanceof CheckpointRefused)) throw new Error("not refused");
  expect(refused.cause).toBeInstanceOf(CheckpointSettlementRefusedError);
  expect(refused.cause).toMatchObject({ status: 409, boardCode: "COMPLETION_REQUIRED", boardMessage: "the handoff is missing repro, observed" });
  expect(posts).toBe(1);
});

test.each(Object.entries(FINAL_SETTLEMENT_REFUSALS))("%s at its own status %d is final", async (code, status) => {
  const h = await harness(); const s = await settlementFixture(h);
  h.response(async () => Response.json({ error: { code, message: code } }, { status }));
  await expect(h.client.settle(h.claim, s.body)).rejects.toMatchObject({ code: "invalid", reason: `service.refused:${code}` });
});

// A retry can fix these: a lease the board has moved on, a conflicting receipt, a 5xx, a code at a status it never has.
test.each([[409, "STALE_LEASE"], [409, "CHECKPOINT_CONFLICT"], [500, "CHECKPOINT_SETTLEMENT_FAILED"], [404, "CHECKPOINT_SETTLEMENT_DISABLED"],
  [500, "COMPLETION_REQUIRED"], [502, "INVALID_OUTCOME"]] as const)("a %d %s settlement keeps today's retry", async (status, code) => {
  const h = await harness(); const s = await settlementFixture(h);
  h.response(async () => Response.json({ error: { code, message: "x" } }, { status }));
  await expect(h.client.settle(h.claim, s.body)).rejects.toMatchObject({ code: "uncertain", reason: `service.status:${status}` });
});

test("only a settlement is ruled on: a source read refused with a rule code is still unavailable", async () => {
  const h = await harness();
  h.response(async () => Response.json({ error: { code: "COMPLETION_REQUIRED" } }, { status: 409 }));
  await expect(h.client.source(h.claim)).rejects.toMatchObject({ code: "unavailable", reason: "service.status:409" });
});
