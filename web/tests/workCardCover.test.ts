import assert from "node:assert/strict";
import test from "node:test";
import {
  BoundedLRU,
  SerialTaskQueue,
  computeVideoSeekTime,
  computeVideoThumbDimensions,
  formatVideoDuration,
  isPptxFile,
  pickCoverColors,
} from "../src/lib/workCardCover.ts";

test("BoundedLRU evicts least recently used entry", () => {
  const cache = new BoundedLRU<string, number>(2);
  cache.set("a", 1);
  cache.set("b", 2);
  assert.equal(cache.get("a"), 1); // touch "a", so "b" is oldest
  cache.set("c", 3);
  assert.equal(cache.has("b"), false);
  assert.equal(cache.get("a"), 1);
  assert.equal(cache.get("c"), 3);
  assert.equal(cache.size, 2);
});

test("SerialTaskQueue executes at most 1 task concurrently and cancels queued tasks", async () => {
  const queue = new SerialTaskQueue();
  let active = 0;
  let maxActive = 0;
  const order: string[] = [];

  const t1 = queue.enqueue(async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    order.push("t1-start");
    await new Promise((r) => setTimeout(r, 20));
    order.push("t1-end");
    active--;
  });
  const t2 = queue.enqueue(async () => {
    order.push("t2-should-not-run");
  });
  const t3 = queue.enqueue(async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    order.push("t3-start");
    await new Promise((r) => setTimeout(r, 10));
    order.push("t3-end");
    active--;
  });

  t2.cancel();
  await Promise.all([t1.promise, t2.promise, t3.promise]);
  assert.equal(maxActive, 1);
  assert.deepEqual(order, ["t1-start", "t1-end", "t3-start", "t3-end"]);
});

test("computeVideoSeekTime clamps to min(1, duration/2)", () => {
  assert.equal(computeVideoSeekTime(41), 1);
  assert.equal(computeVideoSeekTime(1.2), 0.6);
  assert.equal(computeVideoSeekTime(0.4), 0.2);
  assert.equal(computeVideoSeekTime(0), 0);
  assert.equal(computeVideoSeekTime(NaN), 0);
});

test("computeVideoThumbDimensions scales to maxWidth and detects portrait", () => {
  assert.deepEqual(computeVideoThumbDimensions(1280, 720), {
    width: 384,
    height: 216,
    isPortrait: false,
  });
  assert.deepEqual(computeVideoThumbDimensions(720, 1280), {
    width: 384,
    height: 683,
    isPortrait: true,
  });
  assert.deepEqual(computeVideoThumbDimensions(320, 180), {
    width: 320,
    height: 180,
    isPortrait: false,
  });
  assert.equal(computeVideoThumbDimensions(0, 100), null);
});

test("formatVideoDuration formats short and long videos", () => {
  assert.equal(formatVideoDuration(47.5), "0:47");
  assert.equal(formatVideoDuration(125), "2:05");
  assert.equal(formatVideoDuration(3661), "1:01:01");
  assert.equal(formatVideoDuration(0), "");
  assert.equal(formatVideoDuration(undefined), "");
});

test("pickCoverColors enforces readable contrast on dark and light backgrounds", () => {
  assert.deepEqual(pickCoverColors("#fbf8f3"), { background: "#FBF8F3", color: "#282521" });
  assert.deepEqual(pickCoverColors("#172e49"), { background: "#172E49", color: "#FFFFFF" });
  assert.deepEqual(pickCoverColors("invalid"), {});
  assert.deepEqual(pickCoverColors(undefined), {});
});

test("isPptxFile checks extension and OOXML mime type", () => {
  assert.equal(isPptxFile("live2-r3-slides.pptx"), true);
  assert.equal(isPptxFile("DECK.PPTX"), true);
  assert.equal(
    isPptxFile("file", "application/vnd.openxmlformats-officedocument.presentationml.presentation"),
    true,
  );
  assert.equal(isPptxFile("archive.zip"), false);
  assert.equal(isPptxFile("doc.pdf", "application/pdf"), false);
});
