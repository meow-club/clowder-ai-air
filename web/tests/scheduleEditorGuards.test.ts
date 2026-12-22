import assert from "node:assert/strict";
import test from "node:test";
import {
  canCommitTimeForTask,
  createSerialSaveQueue,
  resolveCreateTimeBlock,
  shouldShowSavedFeedback,
} from "../src/components/schedules/scheduleEditorGuards.ts";

test("canCommitTimeForTask blocks stale preview commit after switching tasks", () => {
  assert.equal(canCommitTimeForTask("sched-a", "sched-b"), false);
  assert.equal(canCommitTimeForTask("", "sched-b"), false);
  assert.equal(canCommitTimeForTask("sched-b", "sched-b"), true);
});

test("resolveCreateTimeBlock blocks create while validation is pending or errored", () => {
  assert.equal(resolveCreateTimeBlock({ error: "", pending: false }), "ok");
  assert.equal(resolveCreateTimeBlock({ error: "", pending: true }), "pending");
  assert.equal(resolveCreateTimeBlock({ error: "invalid cron", pending: false }), "error");
  assert.equal(resolveCreateTimeBlock({ error: "invalid cron", pending: true }), "error");
});

test("shouldShowSavedFeedback suppresses saved pill during invalid or pending time edits", () => {
  assert.equal(shouldShowSavedFeedback({ error: "", pending: false }), true);
  assert.equal(shouldShowSavedFeedback({ error: "empty tz", pending: false }), false);
  assert.equal(shouldShowSavedFeedback({ error: "", pending: true }), false);
});

test("createSerialSaveQueue serializes writes and coalesces to latest draft without out-of-order overwrite", async () => {
  const started: string[] = [];
  const committed: string[] = [];
  const resolvers: Array<() => void> = [];
  const settledEvents: Array<{ value: string; hasMore: boolean }> = [];

  const queue = createSerialSaveQueue<string>({
    write: (value) =>
      new Promise<void>((resolve) => {
        started.push(value);
        resolvers.push(() => {
          committed.push(value);
          resolve();
        });
      }),
    onSettled: (value, _ok, _err, hasMore) => {
      settledEvents.push({ value, hasMore });
    },
  });

  // Rapid edits: 04:00 starts immediately; 04:30 and 05:00 coalesce while in flight.
  queue.enqueue("04:00");
  queue.enqueue("04:30");
  queue.enqueue("05:00");

  assert.deepEqual(started, ["04:00"], "second write must wait until first write settles");
  assert.equal(queue.isBusy(), true);

  // Settle first write (04:00) -> queue immediately dispatches coalesced latest (05:00).
  resolvers.shift()!();
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(started, ["04:00", "05:00"], "only latest coalesced value should follow");
  assert.equal(committed.at(-1), "04:00");
  assert.deepEqual(settledEvents, [{ value: "04:00", hasMore: true }]);

  // Settle latest write (05:00) -> server ends at 05:00, never overwritten by 04:00.
  resolvers.shift()!();
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(committed, ["04:00", "05:00"]);
  assert.equal(queue.isBusy(), false);
  assert.deepEqual(settledEvents, [
    { value: "04:00", hasMore: true },
    { value: "05:00", hasMore: false },
  ]);
});
