import assert from "node:assert/strict";
import test from "node:test";
import {
  executeReorderCommit,
  reorderIds,
  resolveAltArrowMove,
  resolveDropSlot,
  resolveDropTargetIndex,
} from "../src/lib/usePointerReorder.ts";

test("reorderIds respects lockedPrefixCount and clamps bounds", () => {
  assert.deepEqual(reorderIds(["a", "b", "c", "d"], 1, 3, 1), ["a", "c", "d", "b"]);
  assert.deepEqual(reorderIds(["a", "b", "c", "d"], 3, 0, 1), ["a", "d", "b", "c"]);
  assert.equal(reorderIds(["a", "b", "c"], 0, 2, 1), null);
  assert.equal(reorderIds(["a", "b", "c"], 1, 1, 1), null);
  assert.equal(reorderIds(["a", "b"], 1, 0, 1), null);
});

test("resolveDropSlot picks insertion slot by row midpoint with locked prefix", () => {
  const rects = [
    { top: 0, height: 100 },
    { top: 100, height: 100 },
    { top: 200, height: 200 },
  ];
  assert.equal(resolveDropSlot(rects, 10, 1), 1);
  assert.equal(resolveDropSlot(rects, 149, 1), 1);
  assert.equal(resolveDropSlot(rects, 151, 1), 2);
  assert.equal(resolveDropSlot(rects, 299, 1), 2);
  assert.equal(resolveDropSlot(rects, 301, 1), 3);
  assert.equal(resolveDropSlot(rects, 20, 0), 0);
});

test("resolveDropTargetIndex converts slot to target index", () => {
  assert.equal(resolveDropTargetIndex(1, 3), 1);
  assert.equal(resolveDropTargetIndex(3, 1), 2);
  assert.equal(resolveDropTargetIndex(2, 1), 1);
  assert.equal(resolveDropTargetIndex(1, 1), 1);
});

test("resolveAltArrowMove moves only with Alt within unlocked range", () => {
  assert.equal(resolveAltArrowMove("ArrowUp", false, 2, 4, 1), null);
  assert.equal(resolveAltArrowMove("ArrowUp", true, 1, 4, 1), null);
  assert.equal(resolveAltArrowMove("ArrowUp", true, 2, 4, 1), 1);
  assert.equal(resolveAltArrowMove("ArrowDown", true, 2, 4, 1), 3);
  assert.equal(resolveAltArrowMove("ArrowDown", true, 3, 4, 1), null);
});

test("executeReorderCommit always rolls back to server-confirmed state across consecutive failures", async () => {
  let confirmed = ["A", "B", "C"];
  let displayed = ["A", "B", "C"];
  let reqSeq = 0;
  const busyLog: boolean[] = [];
  const errors: unknown[] = [];

  const deps = {
    getConfirmed: () => confirmed,
    applyConfirmed: (next: string[]) => {
      confirmed = next;
      displayed = next;
    },
    setDisplay: (next: string[]) => {
      displayed = next;
    },
    nextRequestId: () => ++reqSeq,
    isCurrentRequest: (id: number) => id === reqSeq,
    setBusy: (b: boolean) => busyLog.push(b),
    onError: (e: unknown) => errors.push(e),
  };

  // First reorder ACB fails -> must return to confirmed ABC
  const ok1 = await executeReorderCommit(["A", "C", "B"], async () => {
    throw new Error("save 1 failed");
  }, deps);
  assert.equal(ok1, false);
  assert.deepEqual(confirmed, ["A", "B", "C"]);
  assert.deepEqual(displayed, ["A", "B", "C"]);

  // Second reorder CAB fails -> must still return to confirmed ABC (never ACB)
  const ok2 = await executeReorderCommit(["C", "A", "B"], async () => {
    throw new Error("save 2 failed");
  }, deps);
  assert.equal(ok2, false);
  assert.deepEqual(confirmed, ["A", "B", "C"]);
  assert.deepEqual(displayed, ["A", "B", "C"]);
  assert.equal(errors.length, 2);
  assert.deepEqual(busyLog, [true, false, true, false]);
});
