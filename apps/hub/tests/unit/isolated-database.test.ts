import { describe, expect, test } from "bun:test";
import { isIsolatedTestDatabase } from "../helpers/isolated-database";

const URL_5434 = "postgres://agentpod:agentpod-dev-password@localhost:5434/agentpod";

describe("isIsolatedTestDatabase", () => {
  test("the local test database on loopback:5434 is isolated", () => {
    expect(isIsolatedTestDatabase(URL_5434, {})).toBe(true);
    expect(isIsolatedTestDatabase(URL_5434.replace("localhost", "127.0.0.1"), {})).toBe(true);
  });

  test("any other address is refused without the CI marker", () => {
    for (const url of [
      undefined,
      "",
      "postgres://agentpod:x@localhost:5432/agentpod",
      "postgres://agentpod:x@postgres:5432/agentpod",
      "postgres://agentpod:x@db.example.com:5434/agentpod",
      "postgres://agentpod:x@localhost:5434/production",
    ]) {
      expect(isIsolatedTestDatabase(url, {})).toBe(false);
    }
  });

  test("the CI job's own Postgres service is isolated when the workflow marks it", () => {
    const env = { AGENTPOD_CI_DATABASE: "1" };
    expect(isIsolatedTestDatabase("postgres://agentpod:x@postgres:5432/agentpod", env)).toBe(true);
    expect(isIsolatedTestDatabase("postgres://agentpod:x@localhost:32768/agentpod", env)).toBe(true);
  });

  test("the marker never widens the database name, and only the exact value counts", () => {
    expect(isIsolatedTestDatabase("postgres://agentpod:x@postgres:5432/other", { AGENTPOD_CI_DATABASE: "1" })).toBe(false);
    expect(isIsolatedTestDatabase("postgres://agentpod:x@postgres:5432/agentpod", { AGENTPOD_CI_DATABASE: "true" })).toBe(false);
  });
});
