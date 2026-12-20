import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { STATUS_META } from "../src/lib/api.ts";
import { createWorkingTicker, dotsPainter, progressPainter } from "../src/lib/workingTicker.ts";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

test("STATUS_META uses theme CSS variables so working accent follows minimal and catcafe styles", () => {
  assert.equal(STATUS_META.working.color, "var(--blue)");
  assert.equal(STATUS_META.working.tint, "var(--blue-tint)");
  assert.equal(STATUS_META.working.ink, "var(--blue)");
  assert.equal(STATUS_META.needs_reply.color, "var(--amber)");
  assert.equal(STATUS_META.error.color, "var(--danger)");
});

test("WorkingIndicator renders unified theme-colored cat paw with decorative and status semantics", () => {
  const tsx = readFileSync(path.join(SRC_DIR, "components/WorkingIndicator.tsx"), "utf8");
  assert.match(tsx, /className="working-paw-pad"/);
  assert.match(tsx, /fill="currentColor"/);
  assert.match(tsx, /className="working-paw-toe is-toe-0"/);
  assert.match(tsx, /className="working-paw-toe is-toe-1"/);
  assert.match(tsx, /className="working-paw-toe is-toe-2"/);
  assert.match(tsx, /role=\{isAnnounced \? "status" : undefined\}/);
  assert.match(tsx, /aria-hidden=\{isAnnounced \? undefined : true\}/);

  const sidebarTsx =
    readFileSync(path.join(SRC_DIR, "components/Sidebar.tsx"), "utf8") +
    "\n" +
    readFileSync(path.join(SRC_DIR, "components/sidebar/SidebarTopicRows.tsx"), "utf8") +
    "\n" +
    readFileSync(path.join(SRC_DIR, "components/sidebar/SidebarUnitsList.tsx"), "utf8");
  assert.match(sidebarTsx, /<WorkingIndicator\b/);
  assert.doesNotMatch(sidebarTsx, /className="dot is-breathing/);
  assert.doesNotMatch(
    sidebarTsx,
    /<WorkingIndicator[^>]*size=\{13\}[^>]*topic-row-status-trail/,
    "Sidebar topic-row WorkingIndicator must stay leading (not trailing)",
  );
  const leadingMatches = sidebarTsx.match(
    /<WorkingIndicator size=\{13\}[^/]*\/>[\s\S]{0,360}?\{renderTopicTitleContent\(t\)\}/g,
  );
  assert.equal(
    leadingMatches?.length,
    2,
    "Both flat and tree sidebar topic rows must render WorkingIndicator before the title",
  );
});

test("working paw CSS inherits var(--blue), animates via transform/opacity only, and honors reduced motion", () => {
  const primitives = readFileSync(path.join(SRC_DIR, "styles/primitives.css"), "utf8");
  const staticStatus = readFileSync(path.join(SRC_DIR, "styles/staticStatus.css"), "utf8");
  const tokens = readFileSync(path.join(SRC_DIR, "styles/tokens.css"), "utf8");

  assert.match(primitives, /\.working-ring\s*\{[^}]*color:\s*var\(--blue\)/s);
  assert.match(primitives, /\.working-paw-toe\s*\{[^}]*background:\s*currentColor/s);
  assert.match(primitives, /@keyframes workingPawToe\s*\{[\s\S]*transform:\s*translate3d/s);
  assert.match(primitives, /@keyframes workingPawPad\s*\{[\s\S]*transform:\s*scale/s);
  assert.doesNotMatch(primitives, /stroke-dash(array|offset)/);

  assert.match(staticStatus, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.working-paw-pad/);
  assert.match(staticStatus, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.working-paw-toe/);

  assert.match(tokens, /:root\s*\{[\s\S]*--blue:\s*#2383e2/);
  assert.match(tokens, /:root\[data-theme="dark"\][\s\S]*--blue:\s*#3b93ec/);
  assert.match(tokens, /:root\[data-ui-style="catcafe"\][\s\S]*--blue:\s*#b85f2e/);
  assert.match(tokens, /:root\[data-theme="dark"\]\[data-ui-style="catcafe"\][\s\S]*--blue:\s*#e08d58/);
});

function tickerFixture(reduced = false) {
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const motion = Object.assign(new EventTarget(), { matches: reduced });
  const timers = new Map<number, () => void>();
  let id = 0;
  const subscribe = createWorkingTicker({
    document: doc,
    matchMedia: () => motion as MediaQueryList,
    clock: {
      setInterval(fn) {
        timers.set(++id, fn as () => void);
        return id;
      },
      clearInterval(key) {
        timers.delete(key!);
      },
    },
  });
  const node = () => ({ style: { transform: "" }, isConnected: true });
  const tick = () => timers.forEach((fn) => fn());
  return { subscribe, node, timers, tick, doc, motion };
}

test("mixed indicators share phase and release inline styles on pause and completion", () => {
  const { subscribe, node, timers, tick, doc, motion } = tickerFixture();
  const ring = node();
  const stopRing = subscribe(ring);
  tick();
  const element = (tagName = "I") =>
    ({
      tagName,
      isConnected: true,
      style: { transform: "", marginInline: "", opacity: "" },
    }) as HTMLElement;
  const fill = element("DIV");
  const hint = element("SPAN");
  const dots = [element(), element(), element()];
  const stopDots = subscribe(dots[0], dotsPainter([...dots, hint]));
  const knownProgress = subscribe(fill, progressPainter(fill));
  assert.equal(timers.size, 1);
  const initial = fill.style.transform;
  assert.equal(dots[0].style.opacity, "1");
  tick();
  assert.equal(dots[1].style.opacity, "1");
  assert.equal(hint.style.opacity, "");
  assert.notEqual(fill.style.transform, initial);
  function reset() {
    assert.equal(fill.style.transform, "");
    assert.equal(fill.style.marginInline, "");
    assert.ok(dots.every((dot) => dot.style.opacity === ""));
  }
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  reset();
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(fill.style.marginInline, "0");
  motion.matches = true;
  motion.dispatchEvent(new Event("change"));
  reset();
  motion.matches = false;
  motion.dispatchEvent(new Event("change"));
  tick();
  assert.equal(fill.style.transform, initial);
  knownProgress();
  stopDots();
  tick();
  reset();
  stopRing();
  assert.equal(timers.size, 0);
  assert.equal(getEventListeners(doc, "visibilitychange").length, 0);
  assert.equal(getEventListeners(motion, "change").length, 0);
});
