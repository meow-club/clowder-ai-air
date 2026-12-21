import assert from "node:assert/strict";
import test from "node:test";
import type { UpdateStatus } from "../src/lib/api.ts";
import {
  applyAppUpdate, checkForAppUpdate, dismissUpdateNotice, getAppUpdateState, openUpdateModal,
  resetAppUpdateForTest, type AppUpdateViewState,
} from "../src/lib/appUpdate.ts";
import { setDesktopBridgeForTest } from "../src/lib/desktopBridge.ts";
import { projectTitlebarUpdate, shouldShowAppCornerPill } from "../src/lib/titlebarUpdate.ts";

const BASE: UpdateStatus = { managed: true, runtimeKind: "desktop", currentVersion: "v1.2.3", state: "idle", available: false, latestVersion: "", canSelfUpdate: true };
const AVAILABLE: Partial<UpdateStatus> = { state: "available", available: true, latestVersion: "v2.0.0", canSelfUpdate: true };
const state = (status: Partial<UpdateStatus> = {}, patch: Partial<AppUpdateViewState> = {}): AppUpdateViewState => ({
  autoCheck: true, channel: "stable", status: { ...BASE, ...status }, dismissed: false, modalOpen: false,
  reloadNeeded: false, reloadVersion: "", checking: false, actionError: "", ...patch,
});
const view = (s: Partial<UpdateStatus> = {}, p: Partial<AppUpdateViewState> = {}) => projectTitlebarUpdate(state(s, p));
function expectTone(s: Partial<UpdateStatus>, p: Partial<AppUpdateViewState>, tone: string, apply: boolean, includes: string[] = []) {
  const v = view(s, p);
  assert.ok(v, `expected visible ${tone}`);
  assert.deepEqual([v.tone, v.apply], [tone, apply]);
  assert.ok(v.label.trim() && v.short.trim() && v.hint.trim());
  const visible = `${v.label}\n${v.hint}`;
  for (const part of includes) assert.ok(visible.includes(part), `missing ${part}`);
  return v;
}
test("idle and autoCheck-disabled states take no titlebar space", () => {
  assert.equal(view(), null);
  assert.equal(view({ state: "up_to_date", latestVersion: "v2.0.0" }), null);
  assert.equal(view(AVAILABLE, { autoCheck: false }), null);
});
test("available update projects one-click apply, modal fallback, missing and long versions", () => {
  expectTone(AVAILABLE, { autoCheck: null }, "update", true, ["v1.2.3", "v2.0.0"]);
  expectTone({ ...AVAILABLE, canSelfUpdate: false }, {}, "update", false, ["v1.2.3", "v2.0.0"]);
  expectTone({ ...AVAILABLE, currentVersion: "", latestVersion: "" }, {}, "update", true);
  const longTag = "v9.9.9-windows-x64-desktop-preview-20261231-build-abcdef0123456789";
  const long = view({ ...AVAILABLE, currentVersion: "2.0.0", latestVersion: longTag });
  assert.ok(long?.label.includes(longTag) && long.hint.includes(longTag) && long.hint.includes("v2.0.0"));
});
test("busy states spin, stay visible and only open the modal", () => {
  const labels = new Set<string>();
  for (const st of ["downloading", "installing", "restarting"] as const) {
    labels.add(expectTone({ ...AVAILABLE, state: st }, { autoCheck: false, dismissed: true }, "busy", false, ["v2.0.0"]).label);
  }
  assert.equal(labels.size, 3);
});
test("ready, reload and failure stay visible and keep priority", () => {
  expectTone({ ...AVAILABLE, state: "waiting_idle" }, { autoCheck: false, dismissed: true }, "ready", false, ["v2.0.0"]);
  expectTone(
    { state: "waiting_idle", available: false, canSelfUpdate: false, latestVersion: "v2.0.40-6-g4e3f980" },
    { autoCheck: false, dismissed: true },
    "ready",
    false,
    ["v2.0.40-6-g4e3f980"],
  );
  expectTone({ latestVersion: "v2.1.0" }, { reloadNeeded: true, reloadVersion: "v2.1.0", autoCheck: false }, "reload", true, ["v2.1.0"]);
  expectTone({}, { reloadNeeded: true, reloadVersion: "", autoCheck: false }, "reload", true);
  expectTone({ ...AVAILABLE, state: "error", error: "校验失败\n请重试" }, { autoCheck: false }, "error", false, ["校验失败 请重试"]);
  expectTone(AVAILABLE, { autoCheck: false, actionError: "  下载中断  " }, "error", false, ["下载中断"]);
  assert.equal(view({ state: "error", available: false, error: "网络不可用" }, { actionError: "网络不可用" }), null);
  assert.equal(view({ ...AVAILABLE, state: "downloading" }, { reloadNeeded: true, reloadVersion: "v3.0.0" })?.tone, "reload");
  assert.equal(view({ ...AVAILABLE, state: "downloading", error: "旧错误" }, { actionError: "旧错误" })?.tone, "busy");
});
test("openUpdateModal preserves actionError only when requested", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST" && url.endsWith("/update/apply")) return Response.json({ error: "磁盘空间不足" }, { status: 500 });
    return Response.json({ ...BASE, ...AVAILABLE });
  }) as typeof fetch;
  try {
    resetAppUpdateForTest();
    setDesktopBridgeForTest({ bridgeUrl: "http://127.0.0.1:49999", token: "tok", platform: "windows", canOpenSettings: false, supportsUpdate: true });
    await checkForAppUpdate(); await applyAppUpdate();
    assert.equal(getAppUpdateState().actionError, "磁盘空间不足");
    assert.equal(projectTitlebarUpdate(getAppUpdateState())?.tone, "error");
    openUpdateModal();
    assert.deepEqual([getAppUpdateState().modalOpen, getAppUpdateState().actionError], [true, ""]);
    await applyAppUpdate(); openUpdateModal(true);
    assert.deepEqual([getAppUpdateState().modalOpen, getAppUpdateState().actionError], [true, "磁盘空间不足"]);
  } finally {
    setDesktopBridgeForTest(null);
    resetAppUpdateForTest();
    globalThis.fetch = originalFetch;
  }
});
test("dismissing the notice closes only the modal and keeps the titlebar update", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ ...BASE, ...AVAILABLE })) as typeof fetch;
  try {
    resetAppUpdateForTest();
    setDesktopBridgeForTest({ bridgeUrl: "http://127.0.0.1:49999", token: "tok", platform: "windows", canOpenSettings: false, supportsUpdate: true });
    await checkForAppUpdate();
    openUpdateModal();
    dismissUpdateNotice();
    const st = getAppUpdateState();
    assert.deepEqual([st.modalOpen, st.dismissed], [false, true]);
    const v = projectTitlebarUpdate(st);
    assert.equal(v?.tone, "update");
    assert.ok(`${v?.label} ${v?.hint}`.includes("v2.0.0"));
  } finally {
    setDesktopBridgeForTest(null);
    resetAppUpdateForTest();
    globalThis.fetch = originalFetch;
  }
});
test("app corner pill visibility follows state in browser and stays hidden on desktop", () => {
  const browser = (s: Partial<UpdateStatus>, p: Partial<AppUpdateViewState> = {}) => shouldShowAppCornerPill(state(s, p), false);
  const desktop = (s: Partial<UpdateStatus>, p: Partial<AppUpdateViewState> = {}) => shouldShowAppCornerPill(state(s, p), true);
  assert.equal(browser(AVAILABLE), true);
  assert.equal(browser(AVAILABLE, { autoCheck: null }), false);
  assert.equal(browser(AVAILABLE, { autoCheck: false }), false);
  assert.equal(browser(AVAILABLE, { dismissed: true }), false);
  const visibleInputs: [Partial<UpdateStatus>, Partial<AppUpdateViewState>][] = [
    [AVAILABLE, {}],
    ...(["downloading", "installing", "restarting"] as const).map((st): [Partial<UpdateStatus>, Partial<AppUpdateViewState>] => [
      { ...AVAILABLE, state: st }, { autoCheck: false, dismissed: true },
    ]),
    [{ ...AVAILABLE, state: "waiting_idle" }, { autoCheck: false, dismissed: true }],
    [{ state: "waiting_idle", available: false, canSelfUpdate: false, latestVersion: "v2.0.40-6-g4e3f980" }, { autoCheck: false, dismissed: true }],
    [{}, { reloadNeeded: true, reloadVersion: "v2.1.0", autoCheck: false }],
  ];
  for (const [s, p] of visibleInputs) {
    assert.equal(browser(s, p), true);
    assert.equal(desktop(s, p), false);
  }
});
