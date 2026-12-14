import { describe, expect, test } from "bun:test";
import { askVerify } from "./grant-verify-answer";
import type { BrokerReply, ForgeApiDeps, Grant } from "./grant-types";

const row = { id: "fag_x", mode: "minted", account: "coder-1", expectedLogin: null } as unknown as Grant;
const deps = (data: unknown) =>
  ({ providers: () => ({}), broker: { request: async (): Promise<BrokerReply> => ({ ok: true, data }) } }) as unknown as ForgeApiDeps;
const nodeBroker = { id: "n", nodeId: "n", nodeBroker: { principal: "prn_0123456789abcdef0123" } } as never;
const station = { id: "stn_1", nodeId: "n" } as never;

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
