import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { collectActiveScheduleTopicIds } from "../src/lib/scheduleTopics.ts";

test("collectActiveScheduleTopicIds only includes enabled reuse schedules with a topicId", () => {
  const ids = collectActiveScheduleTopicIds([
    { enabled: true, topicMode: "reuse", topicId: "topic-active" },
    { enabled: false, topicMode: "reuse", topicId: "topic-paused" },
    { enabled: true, topicMode: "new", topicId: "topic-new-mode-stale" },
    { enabled: true, topicMode: "reuse", topicId: "" },
    { enabled: true, topicMode: "reuse", topicId: "   " },
    { enabled: true, topicMode: "reuse", topicId: "  topic-trimmed  " },
  ]);

  assert.deepEqual([...ids].sort(), ["topic-active", "topic-trimmed"]);
});

test("collectActiveScheduleTopicIds keeps topic when at least one bound schedule is enabled", () => {
  const mixed = collectActiveScheduleTopicIds([
    { enabled: false, topicMode: "reuse", topicId: "topic-shared" },
    { enabled: true, topicMode: "reuse", topicId: "topic-shared" },
  ]);
  assert.equal(mixed.has("topic-shared"), true);

  const allPaused = collectActiveScheduleTopicIds([
    { enabled: false, topicMode: "reuse", topicId: "topic-shared" },
    { enabled: false, topicMode: "reuse", topicId: "topic-shared" },
  ]);
  assert.equal(allPaused.has("topic-shared"), false);
});

test("Sidebar does not use historical topic.scheduleId to render the schedule clock icon", () => {
  const sidebarPath = path.resolve(import.meta.dirname, "../src/components/Sidebar.tsx");
  const rowsPath = path.resolve(import.meta.dirname, "../src/components/sidebar/SidebarTopicRows.tsx");
  const unitsPath = path.resolve(import.meta.dirname, "../src/components/sidebar/SidebarUnitsList.tsx");
  const src =
    fs.readFileSync(sidebarPath, "utf8") +
    "\n" +
    fs.readFileSync(rowsPath, "utf8") +
    "\n" +
    fs.readFileSync(unitsPath, "utf8");
  assert.equal(
    src.includes("t.scheduleId"),
    false,
    "Sidebar.tsx must derive the clock icon solely from currently enabled schedules, not historical t.scheduleId",
  );
  assert.equal(
    src.includes("activeScheduleTopicIds"),
    true,
    "Sidebar.tsx should consume activeScheduleTopicIds",
  );
});
