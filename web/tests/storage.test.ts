import test from "node:test";
import assert from "node:assert/strict";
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
