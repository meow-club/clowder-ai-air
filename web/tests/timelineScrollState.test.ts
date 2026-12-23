import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  ANCHOR_SETTLE_MS,
  BOTTOM_PIN_THRESHOLD,
  JUMP_BTN_THRESHOLD,
  SMOOTH_TO_BOTTOM_MS,
  createInitialScrollMachine,
  recordProgrammaticScroll,
  resolveResizeAction,
  resolveRestoredScrollOutcome,
  resolveTailAppendAction,
  transitionAnchor,
  transitionFree,
  transitionOnScroll,
  transitionPinBottom,
  transitionUserIntent,
} from "../src/lib/timelineScrollState.ts";
import {
  applyTimelineAnchor,
  captureTimelineSnapshot,
  readElementTranslateY,
  writeProgrammaticScrollTop,
} from "../src/components/chat/chatTimelineScrollHelpers.ts";

test("initial state starts pinned-bottom, follows streaming resizes & tail appends, and releases immediately on upward scroll", () => {
  let machine = createInitialScrollMachine();
  assert.deepEqual(machine.state, { mode: "pinned-bottom" });

  // ResizeObserver while pinned-bottom triggers instant pin-bottom.
  const resized = resolveResizeAction(machine, "t1", 1000);
  assert.deepEqual(resized.action, { kind: "pin-bottom" });

  // Tail append while pinned-bottom triggers instant pin-bottom.
  assert.equal(resolveTailAppendAction(machine, "public"), "pin-bottom");

  // Even a small upward scroll (20px < BOTTOM_PIN_THRESHOLD) immediately releases pinned-bottom to free.
  const smallUp = transitionOnScroll(machine, {
    scrollTop: 980,
    distanceFromBottom: 20,
    now: 1050,
    prevScrollTop: 1000,
  });
  assert.equal(smallUp.ignored, false);
  assert.deepEqual(smallUp.machine.state, { mode: "free" });
  assert.deepEqual(resolveResizeAction(smallUp.machine, "t1", 1060).action, { kind: "none" });

  // User scrolls further upward past jump button threshold -> stays free and shows jump button.
  const scrolledUp = transitionOnScroll(smallUp.machine, {
    scrollTop: 500,
    distanceFromBottom: JUMP_BTN_THRESHOLD + 40,
    now: 1100,
    prevScrollTop: 980,
  });
  machine = scrolledUp.machine;
  assert.equal(scrolledUp.ignored, false);
  assert.equal(scrolledUp.showJumpToBottom, true);
  assert.equal(scrolledUp.clearUnreadBelow, false);
  assert.equal(scrolledUp.shouldPersistSnapshot, true);
  assert.deepEqual(machine.state, { mode: "free" });

  // Once free, ResizeObserver never fights user scroll; public tail appends mark unread while DMs stay quiet.
  assert.deepEqual(resolveResizeAction(machine, "t1", 1200).action, { kind: "none" });
  assert.equal(resolveTailAppendAction(machine, "public"), "mark-unread");
  assert.equal(resolveTailAppendAction(machine, "dm"), "none");
});

test("programmatic scrollTop writes are absorbed once without misclassifying as user scroll, while diverged scrollTop is honored", () => {
  // Start in anchored state and perform a programmatic anchor alignment to scrollTop=420.
  let machine = transitionAnchor(createInitialScrollMachine(), {
    topicId: "t1",
    anchorId: "m-10",
    anchorOffset: 24,
    settleUntil: 2000,
  });
  machine = recordProgrammaticScroll(machine, 420);

  // Async scroll echo at 420 (within 2px tolerance) is ignored and keeps anchored state intact.
  const echo = transitionOnScroll(machine, {
    scrollTop: 421,
    distanceFromBottom: 600,
    now: 1200,
  });
  assert.equal(echo.ignored, true);
  assert.equal(echo.shouldPersistSnapshot, false);
  assert.equal(echo.machine.state.mode, "anchored");
  assert.equal(echo.machine.programmaticScrollTop, null);

  // A subsequent real scroll event is NOT ignored now that the echo was consumed.
  const realScroll = transitionOnScroll(echo.machine, {
    scrollTop: 380,
    distanceFromBottom: 640,
    now: 1250,
    prevScrollTop: 421,
  });
  assert.equal(realScroll.ignored, false);
  assert.deepEqual(realScroll.machine.state, { mode: "free" });

  // If scrollTop already diverged from expected programmatic value (e.g. momentum wheel), do NOT swallow it.
  const armed = recordProgrammaticScroll(createInitialScrollMachine(), 1000);
  const diverged = transitionOnScroll(armed, {
    scrollTop: 720,
    distanceFromBottom: 280,
    now: 1300,
    prevScrollTop: 1000,
  });
  assert.equal(diverged.ignored, false);
  assert.deepEqual(diverged.machine.state, { mode: "free" });
  assert.equal(diverged.machine.programmaticScrollTop, null);
});

test("writeProgrammaticScrollTop only arms guard when DOM scrollTop actually changes", () => {
  let currentTop = 200;
  const mockEl = {
    get scrollTop() {
      return currentTop;
    },
    set scrollTop(v: number) {
      currentTop = Math.max(0, Math.min(500, v));
    },
  } as unknown as HTMLElement;

  // No-op write returns null so no phantom programmatic guard is armed.
  assert.equal(writeProgrammaticScrollTop(mockEl, 200), null);
  assert.equal(recordProgrammaticScroll(createInitialScrollMachine(), null).programmaticScrollTop, null);

  // Clamped real write returns the effective clamped scrollTop.
  assert.equal(writeProgrammaticScrollTop(mockEl, 999), 500);
  assert.equal(currentTop, 500);
});

test("history prepend preserves free scroll state and absorbs compensation scroll event", () => {
  let machine = transitionFree(createInitialScrollMachine());
  // User is scrolled up at scrollTop=100; prepending adds 600px -> compensation writes scrollTop=700.
  machine = recordProgrammaticScroll(machine, 700);
  const echo = transitionOnScroll(machine, {
    scrollTop: 700,
    distanceFromBottom: 900,
    now: 1500,
  });
  assert.equal(echo.ignored, true);
  assert.deepEqual(echo.machine.state, { mode: "free" });
  assert.equal(echo.machine.programmaticScrollTop, null);
});

test("topic switch restore enters pinned-bottom, anchored, or free accurately and settles anchor drift", () => {
  // 1. No saved snapshot or atBottom snapshot -> pinned-bottom.
  const fresh = resolveRestoredScrollOutcome({
    topicId: "t1",
    saved: null,
    anchored: false,
    appliedScrollTop: 1200,
    distanceFromBottom: 0,
    now: 1000,
  });
  assert.deepEqual(fresh.machine.state, { mode: "pinned-bottom" });
  assert.equal(fresh.showJumpToBottom, false);
  assert.equal(fresh.machine.programmaticScrollTop, 1200);

  // 2. Saved anchor away from bottom -> anchored with settleUntil window.
  const anchored = resolveRestoredScrollOutcome({
    topicId: "t1",
    saved: { atBottom: false, scrollTop: 320, anchorId: "m-5", anchorOffset: 16, updatedAt: 900 },
    anchored: true,
    appliedScrollTop: 340,
    distanceFromBottom: 420,
    now: 1000,
  });
  assert.deepEqual(anchored.machine.state, {
    mode: "anchored",
    topicId: "t1",
    anchorId: "m-5",
    anchorOffset: 16,
    settleUntil: 1000 + ANCHOR_SETTLE_MS,
  });
  assert.equal(anchored.showJumpToBottom, true);

  // During settle window, ResizeObserver re-applies anchor.
  const duringSettle = resolveResizeAction(anchored.machine, "t1", 1000 + ANCHOR_SETTLE_MS - 10);
  assert.deepEqual(duringSettle.action, { kind: "reapply-anchor", anchorId: "m-5", anchorOffset: 16 });

  // After settle window expires, ResizeObserver releases anchor cleanly to free.
  const afterSettle = resolveResizeAction(anchored.machine, "t1", 1000 + ANCHOR_SETTLE_MS + 1);
  assert.deepEqual(afterSettle.action, { kind: "none" });
  assert.deepEqual(afterSettle.machine.state, { mode: "free" });

  // Mismatched topicId also releases anchor cleanly.
  const wrongTopic = resolveResizeAction(anchored.machine, "t2", 1000 + 100);
  assert.deepEqual(wrongTopic.action, { kind: "none" });
  assert.deepEqual(wrongTopic.machine.state, { mode: "free" });

  // 3. Saved anchor not found (fallback scrollTop) away from bottom -> free.
  const fallbackFree = resolveRestoredScrollOutcome({
    topicId: "t1",
    saved: { atBottom: false, scrollTop: 300, anchorId: "deleted", anchorOffset: 0, updatedAt: 900 },
    anchored: false,
    appliedScrollTop: 300,
    distanceFromBottom: 300,
    now: 1000,
  });
  assert.deepEqual(fallbackFree.machine.state, { mode: "free" });
  assert.equal(fallbackFree.showJumpToBottom, true);

  // 4. Saved non-bottom snapshot that lands within BOTTOM_PIN_THRESHOLD promotes to pinned-bottom.
  const nearBottomRestore = resolveRestoredScrollOutcome({
    topicId: "t1",
    saved: { atBottom: false, scrollTop: 980, anchorId: "m-9", anchorOffset: 0, updatedAt: 900 },
    anchored: true,
    appliedScrollTop: 980,
    distanceFromBottom: BOTTOM_PIN_THRESHOLD,
    now: 1000,
  });
  assert.deepEqual(nearBottomRestore.machine.state, { mode: "pinned-bottom" });
  assert.equal(nearBottomRestore.showJumpToBottom, false);
});

test("smooth jump-to-bottom stays pinned across mid-flight scroll frames, completes on arrival, and yields immediately to user interruption", () => {
  const startNow = 5000;
  let machine = transitionPinBottom(transitionFree(createInitialScrollMachine()), {
    smoothUntil: startNow + SMOOTH_TO_BOTTOM_MS,
  });

  // Mid-flight scroll frames are ignored while smooth animation is moving toward bottom.
  const midFlight = transitionOnScroll(machine, {
    scrollTop: 800,
    distanceFromBottom: 400,
    now: startNow + 200,
    prevScrollTop: 600,
  });
  assert.equal(midFlight.ignored, true);
  assert.equal(midFlight.machine.state.mode, "pinned-bottom");
  assert.equal(midFlight.machine.state.smoothUntil, startNow + SMOOTH_TO_BOTTOM_MS);

  // Arrival at bottom clears smoothUntil and settles into plain pinned-bottom.
  const arrived = transitionOnScroll(midFlight.machine, {
    scrollTop: 1180,
    distanceFromBottom: 20,
    now: startNow + 450,
    prevScrollTop: 800,
  });
  assert.equal(arrived.ignored, false);
  assert.deepEqual(arrived.machine.state, { mode: "pinned-bottom" });
  assert.equal(arrived.clearUnreadBelow, true);

  // User interruption mid-flight immediately yields control to free mode.
  const interrupted = transitionUserIntent(machine);
  assert.deepEqual(interrupted.state, { mode: "free" });
  const afterInterruptScroll = transitionOnScroll(interrupted, {
    scrollTop: 750,
    distanceFromBottom: 450,
    now: startNow + 260,
    prevScrollTop: 800,
  });
  assert.equal(afterInterruptScroll.ignored, false);
  assert.deepEqual(afterInterruptScroll.machine.state, { mode: "free" });
  assert.equal(afterInterruptScroll.showJumpToBottom, true);

  // Timeout without reaching bottom also settles back to free cleanly.
  const timedOut = transitionOnScroll(machine, {
    scrollTop: 700,
    distanceFromBottom: 500,
    now: startNow + SMOOTH_TO_BOTTOM_MS + 10,
  });
  assert.equal(timedOut.ignored, false);
  assert.deepEqual(timedOut.machine.state, { mode: "free" });
});

test("releasing bottom pin (e.g. reply fold toggle) and smooth upward jumps do not snap back to pinned-bottom while scrolling up", () => {
  let machine = createInitialScrollMachine();
  machine = transitionFree(machine);
  assert.deepEqual(machine.state, { mode: "free" });

  // Even while still inside BOTTOM_PIN_THRESHOLD, upward scroll motion keeps free mode.
  const upStep = transitionOnScroll(machine, {
    scrollTop: 980,
    distanceFromBottom: 20,
    now: 2000,
    prevScrollTop: 1000,
  });
  assert.equal(upStep.ignored, false);
  assert.deepEqual(upStep.machine.state, { mode: "free" });

  // Scrolling downward back into bottom threshold re-pins cleanly.
  const downStep = transitionOnScroll(upStep.machine, {
    scrollTop: 1000,
    distanceFromBottom: 0,
    now: 2050,
    prevScrollTop: 980,
  });
  assert.equal(downStep.ignored, false);
  assert.deepEqual(downStep.machine.state, { mode: "pinned-bottom" });
  assert.equal(downStep.clearUnreadBelow, true);
});

test("useChatTimelineScroll eliminates heuristic ignoreScrollUntilRef time windows", () => {
  const srcDir = path.resolve(import.meta.dirname, "../src/components/chat");
  const scrollSrc = readFileSync(path.join(srcDir, "useChatTimelineScroll.ts"), "utf8");
  const helpersSrc = readFileSync(path.join(srcDir, "chatTimelineScrollHelpers.ts"), "utf8");
  assert.doesNotMatch(scrollSrc, /ignoreScrollUntilRef|smoothToBottomUntilRef|pendingAnchorRef|isPinnedBottomRef/);
  assert.doesNotMatch(helpersSrc, /ignoreScrollUntilRef|smoothToBottomUntilRef|pendingAnchorRef|isPinnedBottomRef/);
});

test("ChatTimelineContext isolates ref-backed stable actions from memoized env so streaming never breaks row React.memo", () => {
  const componentsDir = path.resolve(import.meta.dirname, "../src/components");
  const ctxSrc = readFileSync(path.join(componentsDir, "ChatTimelineContext.tsx"), "utf8");
  const rowSrc = readFileSync(path.join(componentsDir, "ChatTimelineRow.tsx"), "utf8");
  const dmSrc = readFileSync(path.join(componentsDir, "ChatTimelineDmGroup.tsx"), "utf8");
  const viewSrc = readFileSync(path.join(componentsDir, "chat/ChatTimelineView.tsx"), "utf8");

  // Actions context value must be created once with empty deps via ref proxy.
  assert.match(ctxSrc, /const stableActions = useMemo\(\(\) => createStableTimelineActions\(actionsRef\),\s*\[\]\);/);
  assert.match(ctxSrc, /<TimelineActionsContext\.Provider value=\{stableActions\}>/);
  assert.match(ctxSrc, /<TimelineEnvContext\.Provider value=\{env\}>/);

  // ChatTimelineView must memoize timelineEnv from displayView (not streaming messages).
  assert.match(viewSrc, /const timelineEnv = useMemo<TimelineEnv>\(/);
  const envBlock = viewSrc.slice(
    viewSrc.indexOf("const timelineEnv = useMemo<TimelineEnv>("),
    viewSrc.indexOf("return (", viewSrc.indexOf("const timelineEnv = useMemo<TimelineEnv>(")),
  );
  assert.doesNotMatch(envBlock, /visibleItems|orderedMessages|activeAgentStates|highlightedMsgId|copiedMsgId/);

  // TimelineMessageRowProps and TimelineDmGroupRowProps stay slim (per-row props only).
  const rowPropsMatch = rowSrc.match(/export interface TimelineMessageRowProps \{([\s\S]*?)\}/);
  assert.ok(rowPropsMatch, "expected TimelineMessageRowProps interface");
  const rowPropFields = rowPropsMatch[1]
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("//") && !line.startsWith("/*"));
  assert.ok(rowPropFields.length <= 16, `expected <=16 TimelineMessageRowProps fields, got ${rowPropFields.length}`);

  const dmPropsMatch = dmSrc.match(/export interface TimelineDmGroupRowProps \{([\s\S]*?)\}/);
  assert.ok(dmPropsMatch, "expected TimelineDmGroupRowProps interface");
  const dmPropFields = dmPropsMatch[1]
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("//") && !line.startsWith("/*"));
  assert.equal(dmPropFields.length, 3, `expected 3 TimelineDmGroupRowProps fields, got ${dmPropFields.length}`);

  // agentRuntimeState must only be passed to streaming rows so SSE timestamps never re-render historical rows.
  assert.match(
    viewSrc,
    /agentRuntimeState=\{\s*m\.status === "streaming" && m\.agentId \? viewProps\.activeAgentStates\?\.\[m\.agentId\] : undefined\s*\}/,
  );
});

test("anchor measurement & restoration compensate active CSS translateY on timeline inner during topic-switch glide", () => {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  let activeTransform = "matrix(1, 0, 0, 1, 0, 12)";
  g.window = {
    getComputedStyle: () => ({ transform: activeTransform }),
  };
  try {
    const containerTop = 100;
    let scrollTop = 750;
    const scroller = {
      scrollHeight: 2000,
      clientHeight: 600,
      get scrollTop() {
        return scrollTop;
      },
      set scrollTop(v: number) {
        scrollTop = v;
      },
      getBoundingClientRect: () => ({ top: containerTop, bottom: containerTop + 600 }),
    } as unknown as HTMLElement;

    const makeRow = (id: string, layoutTop: number) =>
      ({
        dataset: { scrollAnchor: id },
        getBoundingClientRect: () => {
          const ty = activeTransform === "none" ? 0 : 12;
          const top = containerTop + layoutTop - scrollTop + ty;
          return { top, bottom: top + 80, height: 80 };
        },
      }) as unknown as HTMLElement;

    const inner = {
      children: [makeRow("m1", 0), makeRow("m2", 770)],
    } as unknown as HTMLElement;

    assert.equal(readElementTranslateY(inner), 12);
    // Snapshot captured during +12px enter animation records true layout offset (20), not 32.
    const snap = captureTimelineSnapshot(scroller, inner);
    assert.equal(snap.anchorId, "m2");
    assert.equal(snap.anchorOffset, 20);

    // Restoring that anchor during +12px animation keeps scrollTop exact (750) instead of drifting by 12px.
    const res = applyTimelineAnchor(scroller, inner, "m2", 20);
    assert.equal(res.found, true);
    assert.equal(res.appliedScrollTop, null);
    assert.equal(scrollTop, 750);

    activeTransform = "none";
    assert.equal(readElementTranslateY(inner), 0);
  } finally {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
  }
});
