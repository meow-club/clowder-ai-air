import assert from "node:assert/strict";
import test from "node:test";
import type { UpdateStatus } from "../src/lib/api.ts";
import {
  applyAppUpdate,
  checkForAppUpdate,
  getAppUpdateState,
  resetAppUpdateForTest,
  startAppUpdateMonitor,
  type AppUpdateViewState,
} from "../src/lib/appUpdate.ts";
import { resetGlobalEventsForTest } from "../src/lib/api/sse.ts";
import { setDesktopBridgeForTest } from "../src/lib/desktopBridge.ts";
import { projectTitlebarUpdate, shouldShowAppCornerPill } from "../src/lib/titlebarUpdate.ts";
import { formatUpdateProgressHeadline, getUpdateProgressPercent } from "../src/lib/updateProgress.ts";

const BASE_STATUS: UpdateStatus = {
  managed: true,
  runtimeKind: "server",
  currentVersion: "v2.0.39",
  state: "downloading",
  available: true,
  latestVersion: "v2.0.40",
  canSelfUpdate: true,
};

function makeState(status: Partial<UpdateStatus>, patch: Partial<AppUpdateViewState> = {}): AppUpdateViewState {
  return {
    autoCheck: false,
    channel: "stable",
    status: { ...BASE_STATUS, ...status },
    dismissed: false,
    modalOpen: false,
    modalMode: "update",
    reloadNeeded: false,
    reloadVersion: "",
    checking: false,
    checkError: "",
    actionError: "",
    ...patch,
  };
}

test("formatUpdateProgressHeadline distinguishes known vs unknown total and stalled warn tone", () => {
  const known = formatUpdateProgressHeadline(
    {
      ...BASE_STATUS,
      progress: {
        phase: "downloading",
        target: "cli",
        downloadedBytes: 8 * 1024 * 1024,
        totalBytes: 20 * 1024 * 1024,
        bytesPerSecond: 2 * 1024 * 1024,
        elapsedMs: 4000,
      },
    },
    "zh",
  );
  assert.ok(known);
  assert.equal(known.pct, 40);
  assert.equal(known.tone, "info");
  assert.equal(known.pillLabel, "CLI 40%");
  assert.equal(known.pillShort, "40%");
  assert.ok(known.stats.includes("8.0 MB / 20.0 MB"));
  assert.ok(known.stats.includes("2.0 MB/s"));

  const unknown = formatUpdateProgressHeadline(
    {
      ...BASE_STATUS,
      runtimeKind: "desktop",
      progress: {
        phase: "downloading",
        target: "desktop",
        downloadedBytes: 12 * 1024 * 1024,
        bytesPerSecond: 1024 * 1024,
        elapsedMs: 12000,
      },
    },
    "zh",
  );
  assert.ok(unknown);
  assert.equal(unknown.pct, null);
  assert.equal(getUpdateProgressPercent(null), null);
  assert.ok(unknown.stats.includes("12.0 MB"));

  const stalled = formatUpdateProgressHeadline(
    {
      ...BASE_STATUS,
      progress: {
        phase: "downloading",
        target: "desktop",
        downloadedBytes: 17 * 1024 * 1024,
        totalBytes: 40 * 1024 * 1024,
        bytesPerSecond: 0,
        elapsedMs: 22000,
        idleMs: 12000,
        stalled: true,
      },
    },
    "zh",
  );
  assert.ok(stalled);
  assert.equal(stalled.tone, "warn");
  assert.equal(stalled.stalled, true);
  assert.equal(stalled.pct, 42);
  assert.equal(projectTitlebarUpdate(makeState({
    progress: {
      phase: "downloading",
      target: "desktop",
      downloadedBytes: 17 * 1024 * 1024,
      totalBytes: 40 * 1024 * 1024,
      bytesPerSecond: 0,
      elapsedMs: 22000,
      idleMs: 12000,
      stalled: true,
    },
  }))?.tone, "warn");
});

test("shouldShowAppCornerPill includes error state even without available flag or autoCheck", () => {
  assert.equal(
    shouldShowAppCornerPill(makeState({ state: "error", available: false, error: "download stalled" }), false),
    true,
  );
  assert.equal(
    shouldShowAppCornerPill(makeState({ state: "error", available: false, error: "download stalled" }), true),
    false,
  );
});

test("applyAppUpdate in browser mode does not arm premature reload timer during downloading", async () => {
  const scheduled: number[] = [];
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origDoc = (globalThis as Record<string, unknown>).document;
  const origFetch = globalThis.fetch;
  const origES = (globalThis as Record<string, unknown>).EventSource;

  class MockEventSource {
    static instances: MockEventSource[] = [];
    url: string;
    listeners = new Map<string, Array<(e: Event) => void>>();
    constructor(url: string) {
      this.url = url;
      MockEventSource.instances.push(this);
    }
    addEventListener(name: string, cb: (e: Event) => void) {
      const list = this.listeners.get(name) ?? [];
      list.push(cb);
      this.listeners.set(name, list);
    }
    emit(name: string, data: unknown) {
      for (const cb of this.listeners.get(name) ?? []) {
        cb({ data: JSON.stringify(data) } as MessageEvent<string>);
      }
    }
    close() {}
  }

  (globalThis as Record<string, unknown>).window = {
    location: { reload: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setTimeout: (_fn: () => void, ms: number) => {
      scheduled.push(ms);
      return scheduled.length;
    },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as Record<string, unknown>).document = {
    visibilityState: "visible",
    documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as Record<string, unknown>).EventSource = MockEventSource;
  const mockReleases = [{ tag: "v2.0.40", body: "release notes" }];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/update/apply")) {
      return Response.json({ ...BASE_STATUS, state: "downloading", releases: mockReleases }, { status: 202 });
    }
    if (url.endsWith("/update/check")) {
      return Response.json({
        ...BASE_STATUS,
        state: "available",
        releases: mockReleases,
      });
    }
    return Response.json({ enabled: false, channel: "stable", version: "v2.0.39" });
  }) as typeof fetch;

  try {
    setDesktopBridgeForTest(null);
    resetAppUpdateForTest();
    resetGlobalEventsForTest();
    const stop = startAppUpdateMonitor();
    await checkForAppUpdate();
    assert.ok(getAppUpdateState().status.releases);

    scheduled.length = 0;
    await applyAppUpdate();
    assert.deepEqual(scheduled, [], "downloading must not schedule reload poll timer");

    const initialReleases = getAppUpdateState().status.releases;
    assert.ok(initialReleases);

    // Emit lightweight update_progress: releases reference must remain identical
    const es = MockEventSource.instances[0];
    es.emit("update_progress", {
      state: "downloading",
      latestVersion: "v2.0.40",
      progress: {
        phase: "downloading",
        target: "cli",
        downloadedBytes: 1024,
        totalBytes: 4096,
        bytesPerSecond: 512,
        elapsedMs: 1000,
      },
    });
    assert.equal(getAppUpdateState().status.releases, initialReleases);
    assert.equal(getAppUpdateState().status.progress?.downloadedBytes, 1024);

    // Entering restarting starts reload poll timer
    es.emit("update_state", { ...BASE_STATUS, state: "restarting", releases: initialReleases });
    assert.equal(scheduled.length, 1);

    // Late downloading progress event must not overwrite restarting state
    es.emit("update_progress", {
      state: "downloading",
      latestVersion: "v2.0.40",
      progress: {
        phase: "downloading",
        target: "cli",
        downloadedBytes: 2048,
        totalBytes: 4096,
        bytesPerSecond: 512,
        elapsedMs: 1500,
      },
    });
    assert.equal(getAppUpdateState().status.state, "restarting");
    stop();
  } finally {
    resetGlobalEventsForTest();
    resetAppUpdateForTest();
    (globalThis as Record<string, unknown>).window = origWindow;
    (globalThis as Record<string, unknown>).document = origDoc;
    (globalThis as Record<string, unknown>).EventSource = origES;
    globalThis.fetch = origFetch;
  }
});
