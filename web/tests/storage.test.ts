import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { storageUpdate, cleanableStorageCount, cleanupReason, groupSize, aggregateStorage, canRevealStorage, storageRepos, canPrioritize, mergedWorktrees, storageRows, storageSize } from "../src/lib/storage.ts";
import { verifiedHeads, selectedRepository, canBrowseWorktree } from "../src/lib/worktree.ts";
import type { WorktreeEntry, ProjectWorktrees, StorageSnapshot, StorageEntry } from "../src/lib/api.ts";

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

test("storage filter bar uses shared SearchField and height-matches the category filter", () => {
  const tsx = fs.readFileSync(
    path.resolve(import.meta.dirname, "../src/components/StorageSettingsTab.tsx"),
    "utf8",
  );
  assert.match(tsx, /<SearchField\b[\s\S]*className="storage-search"/);

  const css = fs.readFileSync(
    path.resolve(import.meta.dirname, "../src/components/StorageSettingsTab.css"),
    "utf8",
  );
  const selectMatch = css.match(/\.storage-filter-select\.sf-trigger\.is-filter\s*\{([\s\S]*?)\}/);
  assert.ok(selectMatch, "StorageSettingsTab.css must define .storage-filter-select.sf-trigger.is-filter");
  assert.match(selectMatch[1], /\bheight\s*:\s*32px\b/);
});

test("same-project repositories stay separate and incomplete roots can be prioritized", () => {
  const rows = ["partial", "complete", "unmeasured"].map((sizeState, i) => ({
    projectId: "parent", repoPath: i === 1 ? "/b" : "/a", sizeState,
  })) as StorageEntry[];
  const repos = storageRepos(rows);
  assert.deepEqual(repos.get("/a"), [rows[0], rows[2]]);
  assert.deepEqual(rows.filter(canPrioritize), repos.get("/a"));
});

test("storage actions share a grid with aligned sizes", () => {
  const component = (file: string) => fs.readFileSync(path.resolve(import.meta.dirname, "../src/components", file), "utf8");
  const css = component("StorageSettingsTab.css");
  assert.match(css, /\.storage-main\s*\{[^}]*grid-template-columns:/);
  assert.match(css, /\.storage-row > b\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
});

test("switching siblings uses repository paths and respects file access", () => {
  const repos = ["/a", "/b"].map(repoPath => ({ projectId: "parent", repoPath })) as ProjectWorktrees[];
  assert.equal(selectedRepository(repos, "/b"), repos[1]);
  assert.equal(selectedRepository(repos, "/gone"), repos[0]);
  assert.equal(canBrowseWorktree({ browsable: false }), false);
  assert.equal(canBrowseWorktree({ browsable: true, prunable: true }), false);
  assert.equal(canBrowseWorktree({}), true);
});

test("truncated orphan folders cannot be prioritized independently of their scan root", () => {
  for (const category of ["works", "attachments", "visuals"]) {
    const root = { group: "clowder", category, sizeState: "partial", cleanKind: "", cleanTargetId: "" } as StorageEntry;
    assert.equal(canPrioritize(root), true);
    assert.equal(canPrioritize({ ...root, orphan: true }), false);
  }
});

test("only PR-confirmed worktrees carry an expected HEAD to removal", () => {
  const rows = [{ path: "/a", head: "abc", prNumber: 129 }, { path: "/b", head: "def" }] as WorktreeEntry[];
  assert.deepEqual(verifiedHeads(rows), { "/a": "abc" });
});

test("memory and config aggregate real paths without hiding searchable files or granting cleanup", () => {
  const entries = ["memory.db", "memory.db-wal", "memory.db-shm", "feedback.json", "friends.json", "relay.json", "server.json"]
    .map((file, i) => ({ path: "/data/" + file, group: "clowder", category: i < 3 ? "memory" : "config",
      name: "data", bytes: 2, files: 1, skippedCount: 0, unreadableCount: 0 } as StorageEntry));
  const rows = aggregateStorage(entries);
  assert.deepEqual(rows.map(r => [r.bytes, r.files, r.path]), [[6, 3, entries[0].path], [8, 4, entries[3].path]]);
  assert.deepEqual(storageRows(rows, "", "server.json", false), [rows[1]]);
  const shell = { ...entries[0], group: "untracked", bytes: 0, sizeState: "unmeasured" } as StorageEntry;
  assert.deepEqual(storageRows([...rows, shell], "", "", true), []);
  assert.equal(canPrioritize(shell), false);
});

test("aggregate reveal selects a usable member and disables unavailable groups", () => {
  const skipped = { group: "clowder", category: "config", path: "/data/feedback.json",
    skippedCount: 1, unreadableCount: 0, files: 0, bytes: 0 } as StorageEntry;
  const valid = { ...skipped, path: "/data/relay.json", skippedCount: 0 };
  const denied = { ...valid, path: "/data/server.json", unreadableCount: 1, sizeState: "partial" as const };
  const [row] = aggregateStorage([skipped, valid, denied]);
  assert.equal(row.path, valid.path);
  assert.equal(canRevealStorage(row), true);
  assert.equal(canRevealStorage(aggregateStorage([skipped, denied])[0]), false);
  assert.equal(canRevealStorage(aggregateStorage([skipped])[0]), false);
});

test("failed cleanup stays in its filtered position until dismissed", () => {
  const failed = { group: "worktrees", category: "worktree", name: "feat-a", path: "/work/a", bytes: 0, pathExists: false } as StorageEntry;
  const remaining = { ...failed, path: "/work/b", bytes: 50, cleanTargetId: "b" };
  const retained = new Map([[failed.path, 100]]);
  const entries = [remaining, failed];
  assert.deepEqual(storageRows(entries, "worktrees", "feat", true, retained), [failed, remaining]);
  assert.deepEqual(storageRows(entries, "cli", "feat", true, retained), []);
  assert.deepEqual(storageRows(entries, "worktrees", "other", false, retained), []);
  assert.deepEqual(storageRows(entries, "worktrees", "feat", true), [remaining]);
  assert.equal(canRevealStorage(failed), false);
  for (const code of ["cleaning_busy", "scanning_busy", "stale_target"]) assert.equal(cleanupReason(code), code);
});

test("progress leaves the list intact and unknown sizes never read as zero", () => {
  const item = { sizeState: "unmeasured" } as StorageEntry;
  const prev = { entries: [item], status: "done" } as StorageSnapshot;
  assert.equal(storageUpdate(prev, { cleanup: { phase: "removing" } } as StorageSnapshot), prev);
  const previous = { ...prev, entries: [{ ...item, cleanTargetId: "previous" }] };
  const scanning = storageUpdate(previous, { status: "scanning" } as StorageSnapshot);
  const inventory = storageUpdate(scanning, { status: "scanning", entries: [item] } as StorageSnapshot);
  assert.equal(inventory?.entries, previous.entries);
  assert.equal(storageUpdate(inventory, prev), prev);
  assert.equal(groupSize([item], 0, "?"), "?");
  assert.equal(groupSize([item, { ...item, sizeState: "complete" }], 1024, "?"), "≥ 1 KB");
  assert.equal(groupSize([{ ...item, sizeState: "complete" }], 0, "?"), "0 B");
});

test("cached snapshot preserves entries and summary during refresh, blocks reveal, and counts cleanable by cleanKind", () => {
  const cachedEntry = {
    group: "clowder", name: "Logs", path: "/data/server.log.1", category: "logs",
    cleanKind: "rotated_log", cleanTargetId: "", bytes: 2048, sizeState: "complete",
  } as StorageEntry;
  const cached = {
    status: "done", cached: true, scannedAt: "2026-12-22T06:00:00Z",
    bytes: 2048, cleanBytes: 2048, files: 1, entries: [cachedEntry],
  } as StorageSnapshot;
  assert.equal(cleanableStorageCount([cachedEntry]), 1);
  assert.deepEqual(storageRows([cachedEntry], "", "", true), [cachedEntry]);
  assert.equal(canRevealStorage(cachedEntry, true), false);
  assert.equal(canRevealStorage(cachedEntry, false), true);
  const refreshing = storageUpdate(cached, {
    status: "scanning", current: "cli", files: 10, bytes: 4096,
    scan: { current: "cli", files: 10, bytes: 4096 },
  } as StorageSnapshot);
  assert.equal(refreshing?.cached, true);
  assert.equal(refreshing?.bytes, 2048);
  assert.equal(refreshing?.entries, cached.entries);
  assert.equal(refreshing?.scan?.files, 10);
});

test("storage css prevents flex shrinking of summary card and avoids infinite animations", () => {
  const css = fs.readFileSync(path.resolve(import.meta.dirname, "../src/components/StorageSettingsTab.css"), "utf8");
  assert.match(css, /\.storage-body\s*>\s*\*\s*\{[^}]*flex-shrink\s*:\s*0/);
  assert.doesNotMatch(css, /@keyframes|animation\s*:/);
});

test("storage tab ignores lightweight scan progress for revision arbitration, drops fake progress, and resets dismissed error on rescan", () => {
  const tsx = fs.readFileSync(path.resolve(import.meta.dirname, "../src/components/StorageSettingsTab.tsx"), "utf8");
  // Lightweight scanning events (!next.entries) must return before revision.current++
  assert.match(tsx, /if\s*\(\s*next\.status\s*===\s*"scanning"\s*&&\s*!next\.entries\s*\)\s*\{\s*progress\.current\?\.\(next\);\s*return;\s*\}/);
  // No fabricated 50,000 denominator percentage bar
  assert.doesNotMatch(tsx, /scanFiles\s*\/\s*50000/);
  // All manual rescan triggers reset dismissedError
  assert.match(tsx, /const\s+triggerScan\s*=\s*\([^)]*\)\s*=>\s*\{\s*setDismissedError\(""\);\s*scan\(priorityPath\);\s*\};/);
});
