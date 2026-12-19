import test from "node:test";
import assert from "node:assert/strict";
import { availablePluginIds, checkNotice, updateNotice } from "../src/lib/pluginUpdates.ts";

const L = (zh: string) => zh;
const item = { id: "genoffice", name: "GenOffice", currentVersion: "1.0.0", changeType: "content" as const };
const check = { ...item, checkable: true, updateAvailable: false, sourceType: "git" };

test("failed and unsupported checks identify a row instead of reporting up to date", () => {
  for (const row of [{ ...check, error: "offline" }, { ...check, checkable: false }]) {
    const result = checkNotice([row], L);
    assert.equal(result.kind, "err");
    assert.equal(result.target, row.id);
  }
});

test("partial updates name only changed plugins and target the failure", () => {
  const result = updateNotice([
    { ...item, status: "updated" },
    { ...item, id: "relay", name: "Relay", status: "unchanged" },
    { ...item, id: "icode", name: "iCode", status: "failed" },
  ], L);
  assert.equal(result.target, "icode");
  assert.match(result.text, /GenOffice.*1\.0\.0/);
  assert.doesNotMatch(result.text, /Relay|iCode/);
  assert.equal(result.kind, "err");
});

test("batch scope contains only plugins with confirmed updates", () => {
  const genoffice = { ...check, updateAvailable: true };
  assert.deepEqual(availablePluginIds({ genoffice }), ["genoffice"]);
  assert.deepEqual(availablePluginIds({ genoffice, relay: { ...check, id: "relay" } }), ["genoffice"]);
  assert.deepEqual(availablePluginIds({}), []);
});
