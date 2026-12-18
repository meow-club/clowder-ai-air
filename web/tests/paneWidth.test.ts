import assert from "node:assert/strict";
import test from "node:test";
import {
  SCENE_WIDTH_SPEC,
  SIDEBAR_WIDTH_SPEC,
  clampPaneWidth,
  getEffectiveSceneMaxWidth,
  getEffectiveSidebarMaxWidth,
  readSavedPaneWidth,
  writeSavedPaneWidth,
  type StorageLike,
} from "../src/lib/paneWidth.ts";

function makeMemoryStorage(initial: Record<string, string> = {}): StorageLike & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem(key) {
      return data.get(key) ?? null;
    },
    setItem(key, value) {
      data.set(key, value);
    },
  };
}

test("clampPaneWidth enforces bounds, rounds floats, and guards non-finite inputs", () => {
  assert.equal(clampPaneWidth(244, SIDEBAR_WIDTH_SPEC), 244);
  assert.equal(clampPaneWidth(312.6, SIDEBAR_WIDTH_SPEC), 313);
  assert.equal(clampPaneWidth(50, SIDEBAR_WIDTH_SPEC), SIDEBAR_WIDTH_SPEC.minWidth);
  assert.equal(clampPaneWidth(999, SIDEBAR_WIDTH_SPEC), SIDEBAR_WIDTH_SPEC.maxWidth);
  assert.equal(clampPaneWidth(Number.NaN, SIDEBAR_WIDTH_SPEC), SIDEBAR_WIDTH_SPEC.defaultWidth);
  assert.equal(clampPaneWidth(Number.POSITIVE_INFINITY, SIDEBAR_WIDTH_SPEC), SIDEBAR_WIDTH_SPEC.defaultWidth);
  assert.equal(clampPaneWidth(400, SIDEBAR_WIDTH_SPEC, 300), 300);
  // Even if effectiveMax is below minWidth, never collapse below minWidth.
  assert.equal(clampPaneWidth(240, SIDEBAR_WIDTH_SPEC, 100), SIDEBAR_WIDTH_SPEC.minWidth);
});

test("getEffectiveSidebarMaxWidth leaves enough space for main island on narrow viewports", () => {
  assert.equal(getEffectiveSidebarMaxWidth(1600), SIDEBAR_WIDTH_SPEC.maxWidth);
  assert.equal(getEffectiveSidebarMaxWidth(800), 344); // 800 - 36 - 420
  assert.equal(getEffectiveSidebarMaxWidth(500), SIDEBAR_WIDTH_SPEC.minWidth);
  assert.equal(getEffectiveSidebarMaxWidth(0), SIDEBAR_WIDTH_SPEC.maxWidth);
});

test("getEffectiveSceneMaxWidth respects side-by-side chat width and overlay breakpoint", () => {
  // Wide desktop: 1600 - 244 - 36 - 320 = 1000, leaving room for the chat
  assert.equal(getEffectiveSceneMaxWidth(1600, 244), 1000);
  // Medium desktop: 1120 - 360 - 36 - 320 = 404
  assert.equal(getEffectiveSceneMaxWidth(1120, 360), 404);
  // Tight desktop above overlay breakpoint: never shrinks below minWidth
  assert.equal(getEffectiveSceneMaxWidth(1070, 480), SCENE_WIDTH_SPEC.minWidth);
  // Overlay drawer (<= 1060px): constrained by viewport - 80, not sidebar width
  assert.equal(getEffectiveSceneMaxWidth(900, 300), 820);
  assert.equal(getEffectiveSceneMaxWidth(600, 300), 520);
  assert.equal(getEffectiveSceneMaxWidth(280, 300), SCENE_WIDTH_SPEC.minWidth);
});

test("readSavedPaneWidth and writeSavedPaneWidth persist and handle corrupt or failing storage", () => {
  const mem = makeMemoryStorage();
  assert.equal(readSavedPaneWidth(SIDEBAR_WIDTH_SPEC, mem), SIDEBAR_WIDTH_SPEC.defaultWidth);

  const saved = writeSavedPaneWidth(SIDEBAR_WIDTH_SPEC, 336.4, mem);
  assert.equal(saved, 336);
  assert.equal(mem.data.get(SIDEBAR_WIDTH_SPEC.storageKey), "336");
  assert.equal(readSavedPaneWidth(SIDEBAR_WIDTH_SPEC, mem), 336);

  // Out-of-range stored values are clamped on read
  mem.data.set(SCENE_WIDTH_SPEC.storageKey, "9999");
  assert.equal(readSavedPaneWidth(SCENE_WIDTH_SPEC, mem), SCENE_WIDTH_SPEC.maxWidth);

  mem.data.set(SCENE_WIDTH_SPEC.storageKey, "not-a-number");
  assert.equal(readSavedPaneWidth(SCENE_WIDTH_SPEC, mem), SCENE_WIDTH_SPEC.defaultWidth);

  // Throwing storage does not throw
  const broken: StorageLike = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("quota");
    },
  };
  assert.equal(readSavedPaneWidth(SIDEBAR_WIDTH_SPEC, broken), SIDEBAR_WIDTH_SPEC.defaultWidth);
  assert.equal(writeSavedPaneWidth(SIDEBAR_WIDTH_SPEC, 310, broken), 310);
});
