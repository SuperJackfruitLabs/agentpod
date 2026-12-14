import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { VERB_PARAMS, VERB_RESULTS } from "./protocol";

// The same file the node agent's Go gateway test decodes: both sides read one set of frames.
const fx = JSON.parse(readFileSync(join(import.meta.dir, "../fixtures/forge-api/frames.json"), "utf8")) as {
  params: Record<string, unknown>;
  results: Record<string, unknown>;
  resultsWithBypass: Record<string, unknown>;
};

const verbs = ["deliver", "policy", "verify", "revoke", "status"].map((v) => `forge.api.${v}` as const);

test("every forge.api params fixture parses with the strict hub schema", () => {
  for (const v of verbs) {
    const r = VERB_PARAMS[v].safeParse(fx.params[v]);
    expect(r.success, `${v}: ${JSON.stringify(r.error?.issues)}`).toBe(true);
  }
});

test("every forge.api result fixture parses with the hub result schema", () => {
  for (const v of verbs) {
    const r = VERB_RESULTS[v].safeParse(fx.results[v]);
    expect(r.success, `${v}: ${JSON.stringify(r.error?.issues)}`).toBe(true);
  }
});

test("a params frame with an extra key is rejected, never stripped", () => {
  for (const v of verbs) {
    expect(VERB_PARAMS[v].safeParse({ ...(fx.params[v] as object), token: "x" }).success).toBe(false);
  }
});

test("the verify result fixture carries the bypass section the node sends", () => {
  const r = VERB_RESULTS["forge.api.verify"].safeParse(fx.resultsWithBypass["forge.api.verify"]);
  expect(r.success).toBe(true);
  if (!r.success) return;
  expect(r.data.bypass?.clients.map((c) => c.outcome)).toEqual(["honoured", "refused-ca", "untested"]);
  expect(r.data.bypass?.brokered).toBe(false);
  expect(r.data.bypass?.measured).toBe("partial");
  expect(r.data.bypass?.wiringBlocked).toContain("HTTPS_PROXY");
  // an older node omits it, and a newer node adding a field or an outcome word is still readable
  expect(VERB_RESULTS["forge.api.verify"].safeParse({ ok: true, isolation: "separate-user" }).success).toBe(true);
  expect(
    VERB_RESULTS["forge.api.verify"].safeParse({
      ok: true,
      isolation: "separate-user",
      bypass: { clients: [{ client: "x", outcome: "new-word", extra: 1 }], brokered: true, extra: 1 },
    }).success,
  ).toBe(true);
});

test("measured is complete|partial only, and brokered is a required boolean", () => {
  const base = { ok: true, isolation: "separate-user" };
  const ok = (bypass: unknown) => VERB_RESULTS["forge.api.verify"].safeParse({ ...base, bypass }).success;
  expect(ok({ clients: [], brokered: false, measured: "complete" })).toBe(true);
  expect(ok({ clients: [], brokered: false })).toBe(true);
  expect(ok({ clients: [], brokered: false, measured: "everything" })).toBe(false);
  expect(ok({ clients: [] })).toBe(false);
});

describe("the node-broker target", () => {
  const nb = (fx as unknown as { nodeBrokerParams: Record<string, Record<string, unknown>> }).nodeBrokerParams;
  const nbResults = (fx as unknown as { nodeBrokerResults: Record<string, unknown> }).nodeBrokerResults;
  const nbVerbs = ["deliver", "verify", "revoke", "status"].map((v) => `forge.api.${v}` as const);

  test("every node-broker params fixture parses, and keeps its target and principal", () => {
    for (const v of nbVerbs) {
      const r = VERB_PARAMS[v].safeParse(nb[v]);
      expect(r.success, `${v}: ${JSON.stringify(r.error?.issues)}`).toBe(true);
      expect(r.data).toEqual(nb[v] as never);
    }
  });

  test("a node-broker verify answer needs no login", () => {
    const r = VERB_RESULTS["forge.api.verify"].safeParse(nbResults["forge.api.verify"]);
    expect(r.success, JSON.stringify(r.error?.issues)).toBe(true);
    expect(r.data).toEqual(nbResults["forge.api.verify"] as never);
  });

  test("a node-broker status answer carries target and registered", () => {
    const r = VERB_RESULTS["forge.api.status"].safeParse(nbResults["forge.api.status"]);
    expect(r.success).toBe(true);
    expect(r.data?.registered).toBe(true);
    expect(r.data?.target).toBe("node-broker");
  });

  test("a node-broker frame names its principal and no station", () => {
    for (const v of ["forge.api.deliver", "forge.api.verify", "forge.api.revoke"] as const) {
      const { principal: _p, ...noPrincipal } = nb[v] ?? {};
      expect(VERB_PARAMS[v].safeParse(noPrincipal).success, `${v} without principal`).toBe(false);
      expect(VERB_PARAMS[v].safeParse({ ...nb[v], stationId: "stn_1" }).success, `${v} with a station`).toBe(false);
      expect(VERB_PARAMS[v].safeParse({ ...nb[v], principal: "coder-1" }).success, `${v} with a malformed principal`).toBe(false);
      expect(VERB_PARAMS[v].safeParse({ ...nb[v], token: "x" }).success, `${v} with a token`).toBe(false);
    }
    expect(VERB_PARAMS["forge.api.status"].safeParse({ target: "node-broker", stationId: "stn_1" }).success).toBe(false);
    expect(VERB_PARAMS["forge.api.status"].safeParse({ target: "node-broker", principal: "prn_1" }).success).toBe(false);
  });

  test("a station frame still needs its station and never names a principal", () => {
    for (const v of ["forge.api.deliver", "forge.api.verify", "forge.api.revoke", "forge.api.status"] as const) {
      const { stationId: _s, ...noStation } = fx.params[v] as Record<string, unknown>;
      expect(VERB_PARAMS[v].safeParse(noStation).success, `${v} without a station`).toBe(false);
      expect(VERB_PARAMS[v].safeParse({ ...(fx.params[v] as object), target: "station" }).success, `${v} target station`).toBe(true);
    }
    expect(VERB_PARAMS["forge.api.verify"].safeParse({ ...(fx.params["forge.api.verify"] as object), principal: "prn_1" }).success).toBe(false);
    const { stationKey: _k, ...noKey } = fx.params["forge.api.deliver"] as Record<string, unknown>;
    expect(VERB_PARAMS["forge.api.deliver"].safeParse(noKey).success).toBe(false);
  });
});
