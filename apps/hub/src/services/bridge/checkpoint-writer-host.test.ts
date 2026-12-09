import { expect, test } from "bun:test";
import { completedAttemptFixture } from "./checkpoint-completed-attempt.test-fixture";
import { writerHostRefusal } from "./checkpoint-writer-host";

const checking = async () => {
  const { attempt } = await completedAttemptFixture();
  return { ...attempt, request: { ...attempt.request, task: { ...attempt.request.task, checks_only: true as const } } };
};

test("a stage that writes is never asked where the card's workspace is", async () => {
  const { attempt } = await completedAttemptFixture();
  expect(await writerHostRefusal(attempt, async () => { throw new Error("asked"); })).toBeUndefined();
});

test("a checks-only stage checks only on the bench host that holds the card's workspace", async () => {
  const attempt = await checking();
  expect(await writerHostRefusal(attempt, async () => attempt.profile.target.host_id)).toBeUndefined();
  expect(await writerHostRefusal(attempt, async () => "another-host")).toMatchObject({ code: "checks_only.other_host" });
  expect((await writerHostRefusal(attempt, async () => "another-host"))?.reason).toContain("never checks anywhere else");
  expect(await writerHostRefusal(attempt, async () => undefined)).toMatchObject({ code: "checks_only.no_writer" });
});
