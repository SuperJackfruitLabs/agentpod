import { describe, expect, test } from "bun:test";
import { askVerify } from "./grant-verify-answer";
import type { BrokerReply, ForgeApiDeps, Grant } from "./grant-types";

const at = new Date("2026-12-14T00:00:00Z");
const row: Grant = {
  id: "fag_x",
  tenantId: "acme",
  stationId: null,
  stationIdSnapshot: "stn_1",
  target: "node-broker",
  nodeId: "n",
  provider: "forgejo",
  instance: "https://forge.example.test",
  mode: "minted",
  principalId: "prn_0123456789abcdef0123",
  account: "coder-1",
  expectedLogin: null,
  repositories: ["acme/app"],
  preset: "read",
  rules: [],
  allowGraphql: false,
  state: "delivered",
  stateReason: null,
  tokenHandle: null,
  generation: 1,
  isolation: null,
  policyPendingSince: null,
  sameUserAckAt: null,
  sameUserAckBy: null,
  sealedBlob: null,
  sealedExpiresAt: null,
  createdBy: "prn_0123456789abcdef0123",
  createdAt: at,
  deliveredAt: at,
  verifiedAt: null,
  revokedAt: null,
  updatedAt: at,
};
// A minted grant's expected login is its account: the providers are never asked.
const deps = (data: unknown): Pick<ForgeApiDeps, "providers" | "broker"> => ({
  providers: () => {
    throw new Error("a minted grant asks no provider");
  },
  broker: { request: async (): Promise<BrokerReply> => ({ ok: true, data }) },
});
const nodeBroker = { id: "n", nodeId: "n", nodeBroker: { principal: "prn_0123456789abcdef0123" } };
const station = { id: "stn_1", nodeId: "n" };

describe("verify answer: login", () => {
  test("a node-broker ok with no login is verified, with the note", async () => {
    const a = await askVerify(deps({ ok: true, isolation: "same-user", reason: "slot-accepted-access-loaded" }), row, nodeBroker);
    expect(a).toEqual({ kind: "ok", isolation: "same-user", note: "node-broker: slot accepted, access loaded; minted for the account by name (identity fixed by construction)" });
  });
  test("a node-broker ok with a mismatched login is wrong-identity", async () => {
    const a = await askVerify(deps({ ok: true, login: "someone-else", isolation: "same-user" }), row, nodeBroker);
    expect(a).toMatchObject({ kind: "failed", code: "wrong-identity" });
  });
  test("a station ok with no login is still wrong-identity", async () => {
    const a = await askVerify(deps({ ok: true, isolation: "separate-user" }), row, station);
    expect(a).toMatchObject({ kind: "failed", code: "wrong-identity" });
  });
});
