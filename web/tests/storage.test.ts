import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mergedWorktrees, storageRows, storageSize } from "../src/lib/storage.ts";
import type { StorageEntry } from "../src/lib/api.ts";

test("batch cleanup includes only visible worktrees with scan credentials", () => {
  const row = { group: "worktrees", cleanKind: "merged_worktree", projectId: "project", cleanTargetId: "a",
    category: "", path: "/repo/a", name: "feature" } as StorageEntry;
  const entries = [row, { ...row, name: "hidden", cleanTargetId: "b" }, { ...row, cleanTargetId: "" }];
  assert.deepEqual(mergedWorktrees(storageRows(entries, "", "feature", false)), [row]);
  assert.deepEqual(mergedWorktrees(storageRows(entries, "cli", "", true)), []);
});

test("storage combines group, localized name, path and safe cleanup filters without reordering the snapshot", () => {
  const entries = [
    { group: "cli", name: "Gemini", path: "/home/.gemini", category: "gemini", bytes: 1 },
    { group: "clowder", name: "Logs", path: "/home/server.log.1", category: "logs", cleanTargetId: "id", bytes: 1024 },
  ] as StorageEntry[];
  assert.deepEqual(storageRows(entries, "", " HOME ", false), [entries[1], entries[0]]);
  assert.deepEqual(storageRows(entries, "cli", "", true), []);
  assert.deepEqual(storageRows(entries, "", "LOGS", true), [entries[1]]);
  assert.equal(storageSize(1536), "1.5 KB");
  assert.equal(storageSize(0), "0 B");
});

test("storage search box resets native input chrome and height-matches the category filter", () => {
  const css = fs.readFileSync(
    path.resolve(import.meta.dirname, "../src/components/StorageSettingsTab.css"),
    "utf8",
  );
  const inputMatch = css.match(/\.storage-search\s+input\s*\{([\s\S]*?)\}/);
  assert.ok(inputMatch, "StorageSettingsTab.css must style .storage-search input");
  assert.match(inputMatch[1], /\bborder\s*:\s*(?:none|0)\b/);
  assert.match(inputMatch[1], /\boutline\s*:\s*none\b/);

  const boxMatch = css.match(/\.storage-search\s*\{([\s\S]*?)\}/);
  const selectMatch = css.match(/\.storage-filter-select\.sf-trigger\.is-filter\s*\{([\s\S]*?)\}/);
  assert.ok(boxMatch && selectMatch, "storage search and filter trigger styles must both be defined");
  assert.match(boxMatch[1], /\bheight\s*:\s*32px\b/);
  assert.match(selectMatch[1], /\bheight\s*:\s*32px\b/);
});
