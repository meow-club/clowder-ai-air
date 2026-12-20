import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { STATUS_META } from "../src/lib/api.ts";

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
  assert.doesNotMatch(tsx, /isWindowsDesktopChrome|workingTicker/);
  assert.match(tsx, /role=\{isAnnounced \? "status" : undefined\}/);
  assert.match(tsx, /aria-hidden=\{isAnnounced \? undefined : true\}/);

  const sidebarTsx = readFileSync(path.join(SRC_DIR, "components/Sidebar.tsx"), "utf8");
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
