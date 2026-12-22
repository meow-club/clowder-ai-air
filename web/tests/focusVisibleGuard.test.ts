import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function walkCssFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkCssFiles(full));
    } else if (entry.name.endsWith(".css")) {
      results.push(full);
    }
  }
  return results.sort();
}

function relSrc(filePath: string): string {
  return path.relative(SRC_DIR, filePath).split(path.sep).join("/");
}

function parseRules(css: string): Array<{ selector: string; body: string }> {
  const clean = stripCssComments(css);
  const rules: Array<{ selector: string; body: string }> = [];
  for (const m of clean.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
    rules.push({
      selector: m[1].replace(/\s+/g, " ").trim(),
      body: m[2].replace(/\s+/g, " ").trim(),
    });
  }
  return rules;
}

test("global tokens.css defines a visible :focus-visible fallback without mutating element border-radius", () => {
  const css = fs.readFileSync(path.join(SRC_DIR, "styles/tokens.css"), "utf8");
  const rules = parseRules(css);
  const focusRule = rules.find((r) => r.selector === ":focus-visible");
  assert.ok(focusRule, "styles/tokens.css must define a global :focus-visible rule");
  assert.match(focusRule.body, /\boutline\s*:\s*2px\s+solid\s+var\(--blue\)/);
  assert.match(focusRule.body, /\boutline-offset\s*:/);
  assert.doesNotMatch(
    focusRule.body,
    /\bborder-radius\s*:\s*inherit\b/,
    "global :focus-visible must not override element-specific border-radius with inherit",
  );
});

test("NavRail focus ring stays inside the 44px rail so overflow-x: hidden never clips it", () => {
  const css = fs.readFileSync(path.join(SRC_DIR, "components/NavRail.css"), "utf8");
  const rules = parseRules(css);

  const btnFocus = rules.find((r) => r.selector === ".nav-rail-btn:focus-visible");
  assert.ok(btnFocus, "NavRail.css must define .nav-rail-btn:focus-visible");
  assert.match(btnFocus.body, /\boutline\s*:\s*2px\s+solid\s+var\(--blue\)/);

  const offsetMatch = btnFocus.body.match(/\boutline-offset\s*:\s*(-?\d+(?:\.\d+)?)(?:px)?\b/);
  assert.ok(offsetMatch, ".nav-rail-btn:focus-visible must declare an explicit outline-offset");
  assert.ok(
    Number(offsetMatch[1]) <= 0,
    `.nav-rail-btn:focus-visible outline-offset (${offsetMatch[1]}px) must be <= 0 to prevent clipping in .nav-rail-tools`,
  );

  const selectedFocus = rules.find((r) => r.selector === ".nav-rail-btn.is-selected:focus-visible");
  assert.ok(selectedFocus, "NavRail.css must preserve selected shadow on .nav-rail-btn.is-selected:focus-visible");
  assert.match(selectedFocus.body, /var\(--shadow-island\)/);
  assert.match(selectedFocus.body, /var\(--blue-tint\)/);
});

test("PaneResizer and ReadingHandles separators render high-contrast blue focus indicators", () => {
  const resizerCss = fs.readFileSync(path.join(SRC_DIR, "ui/PaneResizer.css"), "utf8");
  const resizerRules = parseRules(resizerCss);

  for (const variant of ["is-gutter", "is-edge"] as const) {
    const focusRule = resizerRules.find((r) => r.selector === `.pane-resizer.${variant}:focus-visible`);
    assert.ok(focusRule, `PaneResizer.css must define .pane-resizer.${variant}:focus-visible`);
    assert.match(focusRule.body, /\bbackground\s*:\s*var\(--blue-tint\)/);
    assert.match(focusRule.body, /var\(--blue\)/);

    const afterRule = resizerRules.find((r) => r.selector === `.pane-resizer.${variant}:focus-visible::after`);
    assert.ok(afterRule, `PaneResizer.css must define .pane-resizer.${variant}:focus-visible::after`);
    assert.match(afterRule.body, /\bbackground\s*:\s*var\(--blue\)/);
  }

  const readingCss = fs.readFileSync(path.join(SRC_DIR, "components/ReadingHandles.css"), "utf8");
  const readingRules = parseRules(readingCss);
  const readingFocus = readingRules.find((r) => r.selector === ".is-reading:focus-visible");
  assert.ok(readingFocus, "ReadingHandles.css must define .is-reading:focus-visible");
  assert.match(readingFocus.body, /\bbackground\s*:\s*var\(--blue-tint\)/);
  const readingAfter = readingRules.find((r) => r.selector === ".is-reading:focus-visible::after");
  assert.ok(readingAfter, "ReadingHandles.css must define .is-reading:focus-visible::after");
  assert.match(readingAfter.body, /\bbackground\s*:\s*var\(--blue\)/);
});

test("SearchField subtle variant and clipped sidebar rows provide visible blue focus rings", () => {
  const searchCss = fs.readFileSync(path.join(SRC_DIR, "ui/SearchField.css"), "utf8");
  const searchRules = parseRules(searchCss);
  const subtleFocus = searchRules.find((r) => r.selector === ".srch-field.is-subtle:focus-within");
  assert.ok(subtleFocus, "SearchField.css must define .srch-field.is-subtle:focus-within");
  assert.match(subtleFocus.body, /\bborder-color\s*:\s*var\(--blue\)/);
  assert.match(subtleFocus.body, /\bbox-shadow\s*:[^;]*var\(--blue-tint\)/);

  const sidebarCss = fs.readFileSync(path.join(SRC_DIR, "components/Sidebar.css"), "utf8");
  const sidebarRules = parseRules(sidebarCss);
  const topicRowFocus = sidebarRules.find((r) => r.selector.includes(".topic-row:focus-visible"));
  assert.ok(topicRowFocus, "Sidebar.css must define inset :focus-visible ring for .topic-row (content-visibility: auto)");
  assert.match(topicRowFocus.body, /\boutline\s*:\s*2px\s+solid\s+var\(--blue\)/);
  assert.match(topicRowFocus.body, /\boutline-offset\s*:\s*-\d+(?:\.\d+)?px\b/);

  const worksCss = fs.readFileSync(path.join(SRC_DIR, "styles/works.css"), "utf8");
  const worksRules = parseRules(worksCss);
  const sbNavFocus = worksRules.find((r) => r.selector === ".sb-nav-item:focus-visible");
  assert.ok(sbNavFocus, "works.css must define inset :focus-visible ring for .sb-nav-item");
  assert.match(sbNavFocus.body, /\boutline\s*:\s*2px\s+solid\s+var\(--blue\)/);
  assert.match(sbNavFocus.body, /\boutline-offset\s*:\s*-\d+(?:\.\d+)?px\b/);
});

// Programmatic dialog/drawer focus containers (tabIndex=-1) or mouse-only outline suppression.
const OUTLINE_NONE_EXEMPT_SELECTORS = new Set([
  "components/AccountsSettingsTab.css::.acct-submodal",
  "components/MemorySettingsDrawer.css::.mem-drawer",
  "components/SettingsModal.css::.settings-modal",
  "components/sidebar/TopicGroups.css::.tg-panel",
  "components/LibraryView.css::.lib-conflict-card:focus",
  "components/Sidebar.css::.sb-partner-card:focus:not(:focus-visible), .sb-partner-hit:focus:not(:focus-visible)",
  // Always-visible active editing controls with persistent var(--blue) border/shadow.
  "components/Sidebar.css::.topic-row-rename-input",
  "components/scene/ScenePanel.css::.tree-create-input",
  "ui/LeadRoster.css::.endless-goal-ta",
  // Embedded rich/multiline editors whose outer card owns the :focus-within treatment.
  "components/Composer.css::.rich-composer-editor",
  "components/mobile/MobileComposer.css::.m-composer-input",
]);

test("every stylesheet that sets outline: none provides a visible blue/accent focus replacement", () => {
  const violations: string[] = [];

  for (const file of walkCssFiles(SRC_DIR)) {
    const rel = relSrc(file);
    const rules = parseRules(fs.readFileSync(file, "utf8"));
    const outlineNoneRules = rules.filter((r) => /\boutline\s*:\s*(?:none|0)\b/i.test(r.body));
    if (outlineNoneRules.length === 0) continue;

    const nonExempt = outlineNoneRules.filter(
      (r) => !OUTLINE_NONE_EXEMPT_SELECTORS.has(`${rel}::${r.selector}`),
    );
    if (nonExempt.length === 0) continue;

    const hasAccentFocusReplacement = rules.some(
      (r) =>
        /:focus(?:-visible|-within)?\b/.test(r.selector) &&
        !/:not\(:focus-visible\)/.test(r.selector) &&
        /(?:var\(--blue(?:-tint)?\)|rgba\(35,\s*131,\s*226|var\(--green\))/.test(r.body),
    );

    if (!hasAccentFocusReplacement) {
      violations.push(
        `${rel}: uses outline: none (${nonExempt.map((r) => r.selector).join(", ")}) without a visible accent :focus/:focus-visible/:focus-within replacement`,
      );
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found outline: none controls missing visible keyboard focus indicators:\n${violations.join("\n")}`,
  );
});
