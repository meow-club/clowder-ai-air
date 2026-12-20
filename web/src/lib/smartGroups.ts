import type { GroupChanges } from "./api";
export type Grain = "auto" | "compact" | "detailed";
export function targetRange(n: number, grain: Grain) {
  let [lo, hi] =
    n >= 50
      ? [5, 8]
      : n >= 30
        ? [4, 6]
        : n >= 15
          ? [3, 5]
          : n >= 6
            ? [2, 4]
            : [1, 2];
  hi = Math.min(n, hi);
  if (grain === "compact") {
    hi = Math.min(4, hi);
    lo = 3;
  }
  if (grain === "detailed") lo = 6;
  return [Math.min(lo, hi), hi];
}
export type Suggestion = {
  topicId: string;
  groupName: string;
  expectedGroupName: string;
  selected: boolean;
};
export function previewChanges(
  rows: Suggestion[],
  names: Map<string, string>,
  existing: string[],
) {
  const assignments = rows
    .filter((r) => r.selected)
    .map(({ topicId, groupName, expectedGroupName }) => ({
      topicId,
      groupName: (names.get(groupName) ?? groupName).trim(),
      expectedGroupName,
    }))
    .filter((r) => r.groupName !== r.expectedGroupName);
  const addGroups = [
    ...new Set(
      assignments.map((a) => a.groupName).filter((n) => !existing.includes(n)),
    ),
  ];
  return { assignments, addGroups } satisfies GroupChanges;
}
