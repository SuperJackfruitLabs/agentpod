/** The reason the automatic sync logs for an unexpected apply failure: bounded, without the token. */
import { describe, expect, test } from "bun:test";

import { redactedReason } from "./auto";

describe("redactedReason", () => {
  test("drops the admin token wherever it appears and strips control characters", () => {
    const token = "tok-not-a-secret-123";
    const out = redactedReason(new Error(`fetch https://x/?t=${token} failed\nAuthorization: token ${token}`), token);
    expect(out).not.toContain(token);
    expect(out).toBe("fetch https://x/?t=*** failedAuthorization: token ***");
  });

  test("is bounded, and says something for a thrown non-Error", () => {
    expect(redactedReason("x".repeat(500), "t").length).toBe(201);
    expect(redactedReason(42, "t")).toBe("42");
  });
});
