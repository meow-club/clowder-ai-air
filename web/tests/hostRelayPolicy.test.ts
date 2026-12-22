import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { VIEW_CACHE_KEYS, clearViewCache, getCached, setCached, type HostRelayPolicyCache } from "../src/lib/viewCache.ts";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

test("viewCache stores and retrieves hostRelayPolicy cleanly", () => {
  clearViewCache();
  assert.equal(getCached<HostRelayPolicyCache>(VIEW_CACHE_KEYS.hostRelayPolicy), undefined);
  setCached<HostRelayPolicyCache>(VIEW_CACHE_KEYS.hostRelayPolicy, {
    remoteDevicesDisabled: true,
    publicRelayDisabled: true,
  });
  assert.deepEqual(getCached<HostRelayPolicyCache>(VIEW_CACHE_KEYS.hostRelayPolicy), {
    remoteDevicesDisabled: true,
    publicRelayDisabled: true,
  });
  clearViewCache();
});

test("SettingsModal hides devices tab and guards tab selection when remoteDevicesDisabled is true", () => {
  const settingsModal = fs.readFileSync(path.join(SRC_DIR, "components/SettingsModal.tsx"), "utf8");
  assert.match(settingsModal, /VIEW_CACHE_KEYS\.hostRelayPolicy/);
  assert.match(settingsModal, /remoteDevicesDisabled \? allItems\.filter\(\(\[id\]\) => id !== "devices"\) : allItems/);
  assert.match(settingsModal, /if \(tab === "devices" && !c\.remoteDevicesDisabled\)/);
  assert.match(settingsModal, /if \(remoteDevicesDisabled && nextTab === "devices"\) return;/);
});

test("App startup and global SSE keep hostRelayPolicy synchronized", () => {
  const prefs = fs.readFileSync(path.join(SRC_DIR, "hooks/useAppPreferences.ts"), "utf8");
  const globalStream = fs.readFileSync(path.join(SRC_DIR, "hooks/useGlobalEventStream.ts"), "utf8");
  assert.match(prefs, /VIEW_CACHE_KEYS\.hostRelayPolicy/);
  assert.match(prefs, /remoteDevicesDisabled:\s*Boolean\(h\.remoteDevicesDisabled\)/);
  assert.match(globalStream, /onRelayStatusUpdated:/);
  assert.match(globalStream, /VIEW_CACHE_KEYS\.hostRelayPolicy/);
});

test("Friends UI reflects publicRelayDisabled LAN-only mode without misleading reconnect status", () => {
  const myProfile = fs.readFileSync(path.join(SRC_DIR, "components/friends/MyProfilePane.tsx"), "utf8");
  const detailPane = fs.readFileSync(path.join(SRC_DIR, "components/friends/FriendDetailPane.tsx"), "utf8");
  const addModal = fs.readFileSync(path.join(SRC_DIR, "components/friends/AddFriendModal.tsx"), "utf8");
  assert.match(myProfile, /snapshot\?\.publicRelayDisabled && !snapshot\?\.relayUrl/);
  assert.match(detailPane, /publicRelayDisabled\?: boolean/);
  assert.match(addModal, /publicRelayDisabled\?: boolean/);
});
