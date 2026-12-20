import test from "node:test";
import assert from "node:assert/strict";
import { targetRange, previewChanges } from "../src/lib/smartGroups.ts";

test("target follows the candidate count and detail selection", () => {
  assert.deepEqual(targetRange(54, "auto"), [5, 8]);
  assert.deepEqual(targetRange(54, "compact"), [3, 4]);
  assert.deepEqual(targetRange(54, "detailed"), [6, 8]);
  assert.deepEqual(targetRange(10, "detailed"), [4, 4]);
});
test("apply skips unchecked, unchanged and empty groups and preserves expected membership", () => {
  const rows = [
    {
      topicId: "a",
      groupName: "Other",
      expectedGroupName: "A",
      selected: true,
    },
    {
      topicId: "b",
      groupName: "Empty",
      expectedGroupName: "",
      selected: false,
    },
    { topicId: "c", groupName: "A", expectedGroupName: "A", selected: true },
  ];
  assert.deepEqual(
    previewChanges(rows, new Map([["Other", " 其他 "]]), ["A"]),
    {
      addGroups: ["其他"],
      assignments: [
        { topicId: "a", groupName: "其他", expectedGroupName: "A" },
      ],
    },
  );
  assert.deepEqual(previewChanges(rows, new Map([["Other", "A"]]), ["A"]), {
    addGroups: [],
    assignments: [],
  });
});
