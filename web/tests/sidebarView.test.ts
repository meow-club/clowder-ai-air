import assert from "node:assert/strict";
import test from "node:test";
import type { Topic } from "../src/lib/api.ts";
import {
  buildSidebarProjectGroups,
  selectedGroupTopics,
  canDragProjectGroups,
  canDragUnitInZone,
  collectReorderedTopicIdsForZone,
  computeSidebarViewMenuPosition,
  getPrimaryProjectId,
  mergeReorderedProjectOrder,
  NO_PROJECT_GROUP_ID,
  SIDEBAR_VIEW_MENU_WIDTH,
} from "../src/lib/sidebarView.ts";
import { applyManualTopicOrder, compareTopicsBySort } from "../src/lib/topicFilter.ts";
import { buildSidebarTreeRows } from "../src/lib/topicTree.ts";

function makeTopic(overrides: Partial<Topic> & { id: string }): Topic {
  return {
    title: overrides.title ?? overrides.id,
    status: overrides.status ?? "idle",
    statusNote: overrides.statusNote ?? "",
    lastReadSeq: overrides.lastReadSeq ?? 0,
    unreadCount: overrides.unreadCount ?? 0,
    leadAgentId: overrides.leadAgentId ?? "",
    projects: overrides.projects ?? [],
    preferredAgentIds: overrides.preferredAgentIds ?? [],
    pinned: overrides.pinned ?? false,
    sortOrder: overrides.sortOrder ?? 0,
    archived: overrides.archived ?? false,
    createdAt: overrides.createdAt ?? "2026-12-01T00:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-12-01T00:00:00Z",
    lastActivityAt: overrides.lastActivityAt ?? "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

const P_A = { id: "p-clowder", name: "clowder-ai-air", path: "/repos/clowder", createdAt: "" };
const P_B = { id: "p-heinote", name: "heinote", path: "/repos/heinote", createdAt: "" };

test("primary project grouping places M:N topics once under projects[0] and unassigned last", () => {
  const multi = makeTopic({
    id: "t-multi",
    projects: [P_A, P_B],
    lastActivityAt: "2026-12-19T08:00:00Z",
  });
  const onlyB = makeTopic({
    id: "t-b",
    projects: [P_B],
    lastActivityAt: "2026-12-19T07:00:00Z",
  });
  const solo = makeTopic({
    id: "t-none",
    projects: [],
    lastActivityAt: "2026-12-19T09:00:00Z",
  });

  assert.equal(getPrimaryProjectId(multi), "p-clowder");
  assert.equal(getPrimaryProjectId(solo), NO_PROJECT_GROUP_ID);

  const groups = buildSidebarProjectGroups([multi, onlyB, solo], {
    sortBy: "activity",
    projectOrder: [],
    collapsedProjectIds: {},
    collapsedParentIds: {},
  });

  // Even though solo has the newest timestamp, unassigned bucket always stays last.
  assert.deepEqual(
    groups.map((g) => g.id),
    ["p-clowder", "p-heinote", NO_PROJECT_GROUP_ID],
  );
  // Multi-project topic appears only once (in p-clowder, NOT duplicated in p-heinote).
  assert.deepEqual(
    groups[0].tree.units.map((u) => u.topic?.id),
    ["t-multi"],
  );
  assert.deepEqual(
    groups[1].tree.units.map((u) => u.topic?.id),
    ["t-b"],
  );
});

test("project groups keep pinned topics at the top of each project and cap nested tree depth at 1", () => {
  const root = makeTopic({
    id: "a-root",
    projects: [P_A],
    pinned: false,
    lastActivityAt: "2026-12-19T08:00:00Z",
  });
  const mid = makeTopic({
    id: "a-mid",
    projects: [P_A],
    sourceTopicId: "a-root",
    pinned: false,
    lastActivityAt: "2026-12-19T08:10:00Z",
  });
  const deepChild = makeTopic({
    id: "a-deep",
    projects: [P_A],
    sourceTopicId: "a-mid",
    status: "working",
    pinned: false,
    lastActivityAt: "2026-12-19T08:30:00Z",
  });
  const pinnedInA = makeTopic({
    id: "a-pin",
    projects: [P_A],
    pinned: true,
    sortOrder: 1,
    lastActivityAt: "2026-12-18T00:00:00Z",
  });
  const pinnedInB = makeTopic({
    id: "b-pin",
    projects: [P_B],
    pinned: true,
    sortOrder: 2,
    status: "needs_reply",
    lastActivityAt: "2026-12-17T00:00:00Z",
  });

  const groups = buildSidebarProjectGroups([root, mid, deepChild, pinnedInA, pinnedInB], {
    sortBy: "activity",
    projectOrder: [],
    collapsedProjectIds: { "p-heinote": true },
    collapsedParentIds: {},
  });

  const groupA = groups.find((g) => g.id === "p-clowder")!;
  const groupB = groups.find((g) => g.id === "p-heinote")!;

  // Pinned topic stays at top of its own project group, not pulled out globally.
  assert.equal(groupA.tree.units[0].topic?.id, "a-pin");
  assert.equal(groupA.tree.units[1].kind, "branch");
  assert.equal(groupA.hasWorking, true);

  // Visual depth inside project group is strictly capped at 1 even for multi-level subtopics.
  const deepRow = groupA.tree.rows.find((r) => r.topic.id === "a-deep");
  assert.ok(deepRow);
  assert.equal(deepRow.visualDepth, 1);

  // Collapsed project retains urgent badge metadata.
  assert.equal(groupB.collapsed, true);
  assert.equal(groupB.hasUrgent, true);
  assert.equal(groupB.tree.units[0].topic?.id, "b-pin");
});

test("manual sort freezes unpinned topic order on new activity and honors projectOrder", () => {
  const u1 = makeTopic({
    id: "u1",
    projects: [P_A],
    sortOrder: 2,
    createdAt: "2026-12-10T00:00:00Z",
    lastActivityAt: "2026-12-19T09:00:00Z", // newer message
  });
  const u2 = makeTopic({
    id: "u2",
    projects: [P_A],
    sortOrder: 1,
    createdAt: "2026-12-12T00:00:00Z",
    lastActivityAt: "2026-12-18T00:00:00Z", // older message
  });
  const fresh = makeTopic({
    id: "u-fresh",
    projects: [P_A],
    sortOrder: 0, // brand new topic
    createdAt: "2026-12-19T10:00:00Z",
    lastActivityAt: "2026-12-19T10:00:00Z",
  });
  const b1 = makeTopic({
    id: "b1",
    projects: [P_B],
    sortOrder: 3,
    createdAt: "2026-12-11T00:00:00Z",
    lastActivityAt: "2026-12-15T00:00:00Z",
  });

  // In manual mode: fresh(0) -> u2(1) -> u1(2), incoming message on u1 does NOT jump above u2!
  const manualSorted = [u1, u2, fresh].sort((a, b) => compareTopicsBySort(a, b, "manual"));
  assert.deepEqual(
    manualSorted.map((t) => t.id),
    ["u-fresh", "u2", "u1"],
  );

  // In created mode: fresh(19) -> u2(12) -> u1(10)
  const createdSorted = [u1, u2, fresh].sort((a, b) => compareTopicsBySort(a, b, "created"));
  assert.deepEqual(
    createdSorted.map((t) => t.id),
    ["u-fresh", "u2", "u1"],
  );

  // In project + manual mode: projectOrder pins p-heinote above p-clowder despite older activity.
  const groups = buildSidebarProjectGroups([u1, u2, b1], {
    sortBy: "manual",
    projectOrder: ["p-heinote", "p-clowder"],
    collapsedProjectIds: {},
    collapsedParentIds: {},
  });
  assert.deepEqual(
    groups.map((g) => g.id),
    ["p-heinote", "p-clowder"],
  );
  assert.deepEqual(
    groups[1].tree.units.map((u) => u.topic?.id),
    ["u2", "u1"],
  );
});

test("drag guards lock dragging during search/filter/archived and unlock unpinned only in manual mode", () => {
  const clean = { filterActive: false, query: "", archivedOnly: false };

  assert.equal(canDragProjectGroups({ groupBy: "project", sortBy: "manual" }, clean), true);
  assert.equal(canDragProjectGroups({ groupBy: "project", sortBy: "activity" }, clean), false);
  assert.equal(canDragProjectGroups({ groupBy: "none", sortBy: "manual" }, clean), false);
  assert.equal(
    canDragProjectGroups({ groupBy: "project", sortBy: "manual" }, { ...clean, filterActive: true }),
    false,
  );
  assert.equal(
    canDragProjectGroups({ groupBy: "project", sortBy: "manual" }, { ...clean, query: "abc" }),
    false,
  );

  // Unpinned dragging only allowed in manual mode without active filters
  assert.equal(canDragUnitInZone(false, { groupBy: "none", sortBy: "activity" }, clean), false);
  assert.equal(canDragUnitInZone(true, { groupBy: "none", sortBy: "activity" }, clean), true);
  assert.equal(canDragUnitInZone(false, { groupBy: "none", sortBy: "created" }, clean), false);
  assert.equal(canDragUnitInZone(false, { groupBy: "none", sortBy: "manual" }, clean), true);
  assert.equal(
    canDragUnitInZone(false, { groupBy: "none", sortBy: "manual" }, { ...clean, archivedOnly: true }),
    false,
  );
});

test("applyManualTopicOrder preserves manual order in other projects when reordering one project subset", () => {
  // Topics arrive from backend in activity order, NOT manual sortOrder!
  const a1 = makeTopic({ id: "a1", projects: [P_A], sortOrder: 1, lastActivityAt: "2026-12-10T00:00:00Z" });
  const a2 = makeTopic({ id: "a2", projects: [P_A], sortOrder: 2, lastActivityAt: "2026-12-19T00:00:00Z" });
  const b1 = makeTopic({ id: "b1", projects: [P_B], sortOrder: 3, lastActivityAt: "2026-12-11T00:00:00Z" });
  const b2 = makeTopic({ id: "b2", projects: [P_B], sortOrder: 4, lastActivityAt: "2026-12-18T00:00:00Z" });

  // Backend activity-ordered array has b2 before b1, a2 before a1.
  const backendOrder = [a2, b2, b1, a1];

  // User drags a2 above a1 inside Project A. Project B MUST keep [b1, b2] (sortOrder 3 < 4)!
  const fullOrder = applyManualTopicOrder(backendOrder, ["a2", "a1"]);
  assert.deepEqual(fullOrder, ["a2", "a1", "b1", "b2"]);
});

test("collectReorderedTopicIdsForZone collects branch families cleanly and mergeReorderedProjectOrder preserves hidden projects", () => {
  const root = makeTopic({ id: "t-root", sortOrder: 1 });
  const child = makeTopic({ id: "t-child", sourceTopicId: "t-root", sortOrder: 2 });
  const tree = buildSidebarTreeRows([root, child], {}, null, { sortBy: "manual" });
  const ids = collectReorderedTopicIdsForZone(tree.units, false);
  assert.deepEqual(ids, ["t-root", "t-child"]);

  const merged = mergeReorderedProjectOrder(
    ["p-hidden", "p-a", "p-b", "p-c"],
    ["p-c", "p-a"],
  );
  assert.deepEqual(merged, ["p-hidden", "p-c", "p-b", "p-a"]);
});

test("buildSidebarProjectGroups tracks hasActiveTopic for collapsed project indicators", () => {
  const a1 = makeTopic({ id: "a1", projects: [P_A], lastActivityAt: "2026-12-19T10:00:00Z" });
  const b1 = makeTopic({ id: "b1", projects: [P_B], lastActivityAt: "2026-12-19T09:00:00Z" });

  const withActive = buildSidebarProjectGroups([a1, b1], {
    sortBy: "activity",
    projectOrder: [],
    collapsedProjectIds: { [P_A.id]: true },
    collapsedParentIds: {},
    activeTopicId: "a1",
  });
  const groupA = withActive.find((g) => g.id === P_A.id);
  const groupB = withActive.find((g) => g.id === P_B.id);
  assert.equal(groupA?.hasActiveTopic, true);
  assert.equal(groupA?.collapsed, true);
  assert.equal(groupB?.hasActiveTopic, false);

  const withoutActive = buildSidebarProjectGroups([a1, b1], {
    sortBy: "activity",
    projectOrder: [],
    collapsedProjectIds: {},
    collapsedParentIds: {},
    activeTopicId: null,
  });
  assert.equal(withoutActive.every((g) => !g.hasActiveTopic), true);
});

test("computeSidebarViewMenuPosition right-aligns beneath the trigger on wide sidebars", () => {
  // Wide sidebar (360px, left=56): trigger button sits near right edge at 382..404.
  const pos = computeSidebarViewMenuPosition(
    { left: 382, right: 404, top: 200, bottom: 222 },
    {
      menuWidth: SIDEBAR_VIEW_MENU_WIDTH,
      menuHeight: 168,
      sidebarLeft: 56,
      viewportWidth: 1440,
      viewportHeight: 900,
    },
  );
  assert.equal(pos.left + SIDEBAR_VIEW_MENU_WIDTH, 404);
  assert.equal(pos.left, 160);
  assert.equal(pos.top, 228);
  assert.equal(pos.flipSubLeft, false);
  assert.equal(pos.subBelow, false);
});

test("computeSidebarViewMenuPosition keeps NavRail clear on narrow sidebars while staying beneath trigger", () => {
  // Default 232px sidebar (left=56): trigger button sits at 254..276.
  const defaultPos = computeSidebarViewMenuPosition(
    { left: 254, right: 276, top: 200, bottom: 222 },
    {
      menuWidth: SIDEBAR_VIEW_MENU_WIDTH,
      menuHeight: 168,
      sidebarLeft: 56,
      viewportWidth: 1440,
      viewportHeight: 900,
    },
  );
  assert.equal(defaultPos.left, 56);
  assert.ok(defaultPos.left <= 254 && defaultPos.left + SIDEBAR_VIEW_MENU_WIDTH >= 276);

  // Min 188px sidebar (left=56): trigger button sits at 210..232.
  const narrowPos = computeSidebarViewMenuPosition(
    { left: 210, right: 232, top: 200, bottom: 222 },
    {
      menuWidth: SIDEBAR_VIEW_MENU_WIDTH,
      menuHeight: 168,
      sidebarLeft: 56,
      viewportWidth: 1440,
      viewportHeight: 900,
    },
  );
  assert.equal(narrowPos.left, 56);
  assert.ok(narrowPos.left <= 210 && narrowPos.left + SIDEBAR_VIEW_MENU_WIDTH >= 232);
});

test("computeSidebarViewMenuPosition clamps vertical bounds and flips submenu only when left side has room", () => {
  // Expanding the filter drawer near the bottom clamps top upward within viewport.
  const bottomClamped = computeSidebarViewMenuPosition(
    { left: 382, right: 404, top: 560, bottom: 582 },
    {
      menuWidth: SIDEBAR_VIEW_MENU_WIDTH,
      menuHeight: 420,
      sidebarLeft: 56,
      viewportWidth: 1440,
      viewportHeight: 700,
    },
  );
  assert.equal(bottomClamped.top, 700 - 420 - 12);

  // Scrolled-off trigger above viewport top clamps to top margin.
  const topClamped = computeSidebarViewMenuPosition(
    { left: 382, right: 404, top: -40, bottom: -18 },
    {
      menuWidth: SIDEBAR_VIEW_MENU_WIDTH,
      menuHeight: 168,
      sidebarLeft: 56,
      viewportWidth: 1440,
      viewportHeight: 700,
    },
  );
  assert.equal(topClamped.top, 12);

  // Narrow mobile viewport (375px): stays flush with trigger and does NOT flip submenu off left edge.
  const mobilePos = computeSidebarViewMenuPosition(
    { left: 246, right: 268, top: 180, bottom: 202 },
    {
      menuWidth: SIDEBAR_VIEW_MENU_WIDTH,
      menuHeight: 168,
      sidebarLeft: 0,
      viewportWidth: 375,
      viewportHeight: 700,
    },
  );
  assert.equal(mobilePos.left, 24);
  assert.equal(mobilePos.flipSubLeft, false);
  assert.equal(mobilePos.subBelow, true);

  // When trigger is near right edge of a wider window, submenu flips left cleanly.
  const rightEdgePos = computeSidebarViewMenuPosition(
    { left: 600, right: 622, top: 180, bottom: 202 },
    {
      menuWidth: SIDEBAR_VIEW_MENU_WIDTH,
      menuHeight: 168,
      sidebarLeft: 56,
      viewportWidth: 700,
      viewportHeight: 700,
    },
  );
  assert.equal(rightEdgePos.left, 378);
  assert.equal(rightEdgePos.flipSubLeft, true);
  assert.equal(rightEdgePos.subBelow, false);
});

test("manual groups keep empty and single-topic sections without duplicating rows", () => {
  const project = {...P_A, topicGroups: ["Empty", "One"]};
  const topic = {...makeTopic({id:"t", projects:[project]}), groupName:"One"};
  const opts = {sortBy:"activity" as const, projectOrder:[], collapsedProjectIds:{}, collapsedParentIds:{}};
  const [group] = buildSidebarProjectGroups([topic], opts);
  assert.deepEqual(group.sections.map(g=>[g.name,g.topics.length]), [["Empty",0],["One",1]]);
  assert.equal(group.tree.units.length,0);
  assert.equal(group.count,1);
  assert.equal(buildSidebarProjectGroups([topic], {...opts,hideEmpty:true})[0].sections.length,1);
});

test("manual sections honor pinned topics and the selected sort",()=>{
 const project={...P_A,topicGroups:["A"]};
 const pool=["first","new","pin"].map((id,i)=>makeTopic({id,projects:[project],groupName:"A",pinned:i===2,sortOrder:i,createdAt:"2026-12-0"+(i+1)+"T00:00:00Z"}));
 const order=(sortBy:"manual"|"created")=>buildSidebarProjectGroups(pool,{sortBy,projectOrder:[],collapsedProjectIds:{},collapsedParentIds:{}})[0].sections[0].topics.map(t=>t.id);
 assert.deepEqual(order("created"),["pin","new","first"]);
 assert.deepEqual(order("manual"),["pin","first","new"]);
});
test("batch moves include selections hidden by search and exclude other projects",()=>{
 const a=makeTopic({id:"a",projects:[P_A]}),b=makeTopic({id:"b",projects:[P_A]}),other=makeTopic({id:"c",projects:[P_B]});
 assert.deepEqual(selectedGroupTopics([a,b,other],P_A.id,["a","b","c"]),[a,b]);
});
