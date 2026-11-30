import { expect, spyOn, test } from "bun:test";
import { BenchUnwatchAdminRequest, BenchWatchAdminRequest } from "@agentpod/contract";
import type { LogAdminActionInput } from "../../models/admin-audit-log";
import { cardWatchTarget, unwatchCardBench, watchCardBench, watchPrincipal, type WatchCandidate, type WatchDeps,
  type WatchTarget } from "./bench-watch";

const BENCH_KEY = "cp_" + "c".repeat(64);
const BENCH_ID = "1".repeat(32);
const target: WatchTarget = { nodeId: "node_bench", tenantId: "fleet_t", boardId: "brd_b", stationId: "stn_s", cardId: "card_abc123",
  benchKey: BENCH_KEY, benchId: BENCH_ID };
const PUBLIC_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHdhdGNoZXIta2V5LWZpeHR1cmU watcher@example";
const CERTIFICATE = "ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAxQG9wZW5zc2guY29t";
const credential = {
  certificate: CERTIFICATE, user: "b-0123456789abcdef0123456789abcdef", address: "10.0.0.5:2222",
  host_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGhvc3Qta2V5LWZpeHR1cmU",
  host_key_fingerprint: "SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG", working_directory: "/bounded/benches/card-1",
  valid_before: "2026-11-29T12:15:00Z", grant_id: "89abcdef0123456789abcdef01234567", principal: "agentpod:usr_1",
};
const issued = { state: "issued", credential, grant_expires_at: "2026-11-29T20:00:00Z" };

interface Sent { nodeId: string; verb: string; params: unknown }
function fakes(over: { reply?: unknown; caps?: string[] | undefined; online?: boolean; target?: WatchTarget | undefined;
  ok?: boolean; error?: string } = {}) {
  const sent: Sent[] = [];
  const audited: LogAdminActionInput[] = [];
  const deps: WatchDeps = {
    audit: async (entry) => { audited.push(entry); return "audit_1"; },
    target: async () => ("target" in over ? over.target : target),
    capabilities: async () => ("caps" in over ? over.caps : ["bench.registry.manage", "bench.watch"]),
    online: () => over.online ?? true,
    request: async (nodeId, verb, params) => {
      sent.push({ nodeId, verb, params });
      return over.ok === false ? { ok: false, error: over.error ?? "timeout" } : { ok: true, data: over.reply ?? issued };
    },
  };
  return { deps, sent, audited };
}
const watchReq = (extra: Record<string, unknown> = {}) => BenchWatchAdminRequest.parse({ cardId: target.cardId, publicKey: PUBLIC_KEY, ...extra });
const quiet = () => {
  const spies = [spyOn(console, "log"), spyOn(console, "warn"), spyOn(console, "error")].map((s) => s.mockImplementation(() => {}));
  return { lines: () => spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" "))), restore: () => spies.forEach((s) => s.mockRestore()) };
};

function candidate(attemptId: string, createdAt: number, facts: { card?: string; station?: string; node?: string; bad?: boolean } = {}): WatchCandidate {
  return { tenantId: "fleet_t", boardId: "brd_b", attemptId, createdAt: new Date(createdAt), check: () => {
    if (facts.bad) throw new Error("ledger.row");
    return { request: { identity: { card_id: facts.card ?? "card_abc123", station_id: facts.station ?? "stn_s" } },
      profile: { target: { node_id: facts.node ?? "node_old" } }, bench: { key: BENCH_KEY, id: BENCH_ID } };
  } };
}

test("resolves the newest attempt's bench node for a card", async () => {
  const q = quiet();
  try {
    const seen: string[] = [];
    const found = await cardWatchTarget("fleet_t", "card_abc123", { candidates: async (tenantId, cardId) => {
      seen.push(`${tenantId}/${cardId}`);
      return [
        candidate("attempt_0001", 1_000, { node: "node_old", station: "stn_old" }),
        // A row that only mentions the card, whose checked request names another, is not this card's.
        candidate("attempt_0004", 4_000, { node: "node_other", card: "card_other1" }),
        candidate("attempt_0003", 3_000, { node: "node_new", station: "stn_new" }),
        candidate("attempt_0002", 2_000, { node: "node_mid" }),
      ];
    } });
    expect(seen).toEqual(["fleet_t/card_abc123"]);
    expect(found).toEqual({ nodeId: "node_new", tenantId: "fleet_t", boardId: "brd_b", stationId: "stn_new", cardId: "card_abc123",
      benchKey: BENCH_KEY, benchId: BENCH_ID });
    expect(await cardWatchTarget("fleet_t", "card_abc123", { candidates: async () => [] })).toBeUndefined();
  } finally { q.restore(); }
});

test("fails closed when the card's newest row does not pass its checks: no bench, never an older one", async () => {
  const q = quiet();
  try {
    const found = await cardWatchTarget("fleet_t", "card_abc123", { candidates: async () => [
      candidate("attempt_0001", 1_000, { node: "node_old" }),
      candidate("attempt_0002", 2_000, { bad: true }),
    ] });
    expect(found).toBeUndefined();
  } finally { q.restore(); }
});

test("sends bench.watch with the caller's principal and 8 hours by default", async () => {
  const q = quiet();
  try {
    const { deps, sent } = fakes();
    const out = await watchCardBench("usr_1", "fleet_t", watchReq(), deps);
    expect(out.status).toBe(200);
    expect(sent).toEqual([{ nodeId: "node_bench", verb: "bench.watch", params: { tenant_id: "fleet_t", board_id: "brd_b",
      station_id: "stn_s", card_id: "card_abc123", principal: "agentpod:usr_1", public_key: PUBLIC_KEY, grant_hours: 8 } }]);
    expect(out.body).toEqual({ certificate: CERTIFICATE, user: credential.user, address: "10.0.0.5:2222", hostKey: credential.host_key,
      hostKeyFingerprint: credential.host_key_fingerprint, workingDirectory: "/bounded/benches/card-1", validBefore: "2026-11-29T12:15:00Z",
      grantId: credential.grant_id, grantExpiresAt: "2026-11-29T20:00:00Z", principal: "agentpod:usr_1" });
    const three = fakes();
    await watchCardBench("usr_1", "fleet_t", watchReq({ hours: 3 }), three.deps);
    expect(three.sent[0]?.params).toMatchObject({ grant_hours: 3 });
    expect(watchPrincipal("usr_1")).toBe("agentpod:usr_1");
    // A user id the principal rule cannot hold is refused before anything is asked.
    const bad = fakes();
    expect((await watchCardBench("usr 1", "fleet_t", watchReq(), bad.deps)).status).toBe(400);
    expect((await watchCardBench("u".repeat(119), "fleet_t", watchReq(), bad.deps)).status).toBe(400);
    expect(bad.sent).toEqual([]);
  } finally { q.restore(); }
});

test("maps watchers_off to 409", async () => {
  const q = quiet();
  try {
    const out = await watchCardBench("usr_1", "fleet_t", watchReq(), fakes({ reply: { state: "refused", code: "watchers_off" } }).deps);
    expect(out.status).toBe(409);
    expect(out.body).toMatchObject({ error: "watching is off on this bench host", code: "watchers_off" });
  } finally { q.restore(); }
});

test("maps invalid to 400, conflict and unsupported to 409, unavailable to 503", async () => {
  const q = quiet();
  try {
    const status = async (code: string) => {
      const out = await watchCardBench("usr_1", "fleet_t", watchReq(), fakes({ reply: { state: "refused", code } }).deps);
      return { status: out.status, error: String(out.body.error), code: out.body.code };
    };
    expect((await status("invalid")).status).toBe(400);
    const forbidden = await status("forbidden");
    expect(forbidden.status).toBe(403);
    // The admin guard already decided the caller may watch: the 403 names the bench host's causes, never the caller's rights.
    expect(forbidden.error).toContain("has no labels yet");
    expect(forbidden.error).toContain("re-created");
    expect(forbidden.error).not.toMatch(/may not|not allowed|permission/);
    expect((await status("not_found")).status).toBe(404);
    expect((await status("conflict")).status).toBe(409);
    const unsupported = await status("unsupported");
    expect(unsupported.status).toBe(409);
    expect(unsupported.error).toContain("fleet nodes update");
    expect((await status("unavailable")).status).toBe(503);
    // A code the contract does not know is still a refusal: 502, naming it.
    expect(await status("brand_new")).toMatchObject({ status: 502, code: "brand_new" });
    // No bench for the card, an offline node, a lost answer and a reply that is not one.
    expect(await watchCardBench("usr_1", "fleet_t", watchReq(), fakes({ target: undefined }).deps))
      .toEqual({ status: 404, body: { error: "no bench for this card" } });
    const offline = fakes({ online: false });
    expect((await watchCardBench("usr_1", "fleet_t", watchReq(), offline.deps)).status).toBe(503);
    expect(offline.sent).toEqual([]);
    expect((await watchCardBench("usr_1", "fleet_t", watchReq(), fakes({ ok: false, error: "node disconnected" }).deps)).status).toBe(503);
    expect((await watchCardBench("usr_1", "fleet_t", watchReq(), fakes({ ok: false, error: "timeout" }).deps)).status).toBe(502);
    expect((await watchCardBench("usr_1", "fleet_t", watchReq(), fakes({ reply: { state: "issued" } }).deps)).status).toBe(502);
    // Unwatch maps refusals the same way and says what was removed before one.
    const half = await unwatchCardBench("usr_1", "fleet_t", BenchUnwatchAdminRequest.parse({ cardId: target.cardId }),
      fakes({ reply: { state: "refused", code: "unavailable", removed: 1 } }).deps);
    expect(half).toMatchObject({ status: 503, body: { code: "unavailable", removed: 1 } });
  } finally { q.restore(); }
});

test("refuses with 409 before any node call when the node lacks the bench.watch capability", async () => {
  const q = quiet();
  try {
    const old = fakes({ caps: ["bench.registry.manage"] });
    const out = await watchCardBench("usr_1", "fleet_t", watchReq(), old.deps);
    expect(out.status).toBe(409);
    expect(out.body.error).toBe("the bench host's node is too old to relay watching; run fleet nodes update");
    const un = await unwatchCardBench("usr_1", "fleet_t", BenchUnwatchAdminRequest.parse({ cardId: target.cardId }), old.deps);
    expect(un.status).toBe(409);
    expect(old.sent).toEqual([]);
    // A node that is not in this workspace is not asked either.
    const foreign = fakes({ caps: undefined });
    expect((await watchCardBench("usr_1", "fleet_t", watchReq(), foreign.deps)).status).toBe(404);
    expect(foreign.sent).toEqual([]);
  } finally { q.restore(); }
});

test("unwatch sends bench.unwatch for the caller's principal", async () => {
  const q = quiet();
  try {
    const { deps, sent } = fakes({ reply: { state: "revoked", removed: 2 } });
    const out = await unwatchCardBench("usr_1", "fleet_t", BenchUnwatchAdminRequest.parse({ cardId: target.cardId }), deps);
    expect(out).toEqual({ status: 200, body: { removed: 2 } });
    expect(sent).toEqual([{ nodeId: "node_bench", verb: "bench.unwatch", params: { tenant_id: "fleet_t", board_id: "brd_b",
      station_id: "stn_s", card_id: "card_abc123", principal: "agentpod:usr_1" } }]);
    const none = await unwatchCardBench("usr_1", "fleet_t", BenchUnwatchAdminRequest.parse({ cardId: target.cardId }),
      fakes({ reply: { state: "absent", removed: 0 } }).deps);
    expect(none).toEqual({ status: 200, body: { removed: 0 } });
  } finally { q.restore(); }
});

test("never logs the certificate line", async () => {
  const q = quiet();
  try {
    expect((await watchCardBench("usr_1", "fleet_t", watchReq(), fakes().deps)).status).toBe(200);
    await watchCardBench("usr_1", "fleet_t", watchReq(), fakes({ reply: { state: "refused", code: "watchers_off" } }).deps);
    const lines = q.lines();
    expect(lines.some((l) => l.includes(credential.grant_id))).toBe(true);
    expect(lines.some((l) => l.includes("SHA256:"))).toBe(true);
    for (const line of lines) {
      expect(line).not.toContain(CERTIFICATE.split(" ")[1] ?? CERTIFICATE);
      expect(line).not.toContain("AAAAC3NzaC1lZDI1NTE5AAAAIHdhdGNoZXIta2V5LWZpeHR1cmU");
    }
  } finally { q.restore(); }
});

test("audits a watch with ids only: actor, card, bench, node, principal and the grant", async () => {
  const q = quiet();
  try {
    const { deps, audited } = fakes();
    expect((await watchCardBench("usr_1", "fleet_t", watchReq(), deps)).status).toBe(200);
    expect(audited).toEqual([{ tenantId: "fleet_t", adminUserId: "usr_1", action: "bench_watch", targetResourceId: "card_abc123",
      targetResourceType: "card", details: { boardId: "brd_b", stationId: "stn_s", nodeId: "node_bench", benchKey: BENCH_KEY,
        benchId: BENCH_ID, principal: "agentpod:usr_1", grantIds: [credential.grant_id], hours: 8,
        grantExpiresAt: "2026-11-29T20:00:00Z" } }]);
    const row = JSON.stringify(audited);
    for (const secret of [CERTIFICATE.split(" ")[1] ?? CERTIFICATE, PUBLIC_KEY.split(" ")[1] ?? PUBLIC_KEY, credential.host_key.split(" ")[1] ?? "",
      "SHA256:", "ssh-", credential.address]) expect(row).not.toContain(secret);
    // A refusal grants nothing and writes no row.
    const refusedRun = fakes({ reply: { state: "refused", code: "watchers_off" } });
    await watchCardBench("usr_1", "fleet_t", watchReq(), refusedRun.deps);
    expect(refusedRun.audited).toEqual([]);
  } finally { q.restore(); }
});

test("audits an unwatch that removed grants, and a partial one, with the count", async () => {
  const q = quiet();
  try {
    const req = BenchUnwatchAdminRequest.parse({ cardId: target.cardId });
    const done = fakes({ reply: { state: "revoked", removed: 2 } });
    await unwatchCardBench("usr_1", "fleet_t", req, done.deps);
    expect(done.audited).toEqual([{ tenantId: "fleet_t", adminUserId: "usr_1", action: "bench_unwatch", targetResourceId: "card_abc123",
      targetResourceType: "card", details: { boardId: "brd_b", stationId: "stn_s", nodeId: "node_bench", benchKey: BENCH_KEY,
        benchId: BENCH_ID, principal: "agentpod:usr_1", outcome: "revoked", removed: 2 } }]);
    const half = fakes({ reply: { state: "refused", code: "unavailable", removed: 1 } });
    await unwatchCardBench("usr_1", "fleet_t", req, half.deps);
    expect(half.audited[0]?.details).toMatchObject({ outcome: "refused", code: "unavailable", removed: 1 });
    // Nothing was there to remove, or nothing was removed before a refusal: no row.
    const none = fakes({ reply: { state: "absent", removed: 0 } });
    await unwatchCardBench("usr_1", "fleet_t", req, none.deps);
    const refusedRun = fakes({ reply: { state: "refused", code: "forbidden", removed: 0 } });
    await unwatchCardBench("usr_1", "fleet_t", req, refusedRun.deps);
    expect([...none.audited, ...refusedRun.audited]).toEqual([]);
  } finally { q.restore(); }
});
