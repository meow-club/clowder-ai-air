import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

// Per-file line budget across all stylesheets (zero legacy exemptions).
const MAX_LINES_PER_FILE = 1200;
const RETIRED_STYLESHEETS = new Set([
  "styles/app.css",
  "styles/library.css",
  "styles/usage.css",
]);

function walkFiles(dir: string, exts: string[]): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results.sort();
}

function relSrc(filePath: string): string {
  return path.relative(SRC_DIR, filePath).split(path.sep).join("/");
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractCssClasses(css: string): Set<string> {
  const clean = stripCssComments(css);
  const classes = new Set<string>();
  // Match selectors before `{` (skipping property values inside declarations).
  const withoutDecls = clean.replace(/\{[^{}]*\}/g, "{}");
  for (const m of withoutDecls.matchAll(/\.([a-zA-Z_][a-zA-Z0-9_-]*)/g)) {
    classes.add(m[1]);
  }
  return classes;
}

test("CSS files stay within per-file line budgets and monolithic sheets stay retired", () => {
  const cssFiles = walkFiles(SRC_DIR, [".css"]);
  assert.ok(cssFiles.length > 0, "expected CSS files under web/src");

  const rels = cssFiles.map(relSrc);
  for (const retired of RETIRED_STYLESHEETS) {
    assert.ok(
      !rels.includes(retired),
      `${retired} is retired; place styles in colocated components/*.css or styles/primitives.css`,
    );
  }

  const violations: string[] = [];
  for (const file of cssFiles) {
    const rel = relSrc(file);
    const lines = fs.readFileSync(file, "utf8").split("\n").length;
    if (lines > MAX_LINES_PER_FILE) {
      violations.push(`${rel}: ${lines} lines > cap ${MAX_LINES_PER_FILE}`);
    }
  }
  assert.deepEqual(violations, [], `CSS line budget exceeded:\n${violations.join("\n")}`);
});

test("every CSS file under web/src is imported by at least one TS/TSX module", () => {
  const cssFiles = walkFiles(SRC_DIR, [".css"]);
  const codeFiles = walkFiles(SRC_DIR, [".ts", ".tsx"]);

  const imported = new Set<string>();
  for (const codeFile of codeFiles) {
    const content = fs.readFileSync(codeFile, "utf8");
    const dir = path.dirname(codeFile);
    for (const m of content.matchAll(/import\s+["']([^"']+\.css)["']/g)) {
      const spec = m[1];
      if (spec.startsWith(".")) {
        const resolved = relSrc(path.resolve(dir, spec));
        imported.add(resolved);
      }
    }
  }

  const orphans = cssFiles.map(relSrc).filter((rel) => !imported.has(rel));
  assert.deepEqual(orphans, [], `Orphan CSS files not imported anywhere:\n${orphans.join("\n")}`);
});

test("main.tsx loads base CSS layers (tokens -> primitives -> layout) before App", () => {
  const mainContent = fs.readFileSync(path.join(SRC_DIR, "main.tsx"), "utf8");
  const idxTokens = mainContent.indexOf('"./styles/tokens.css"');
  const idxPrimitives = mainContent.indexOf('"./styles/primitives.css"');
  const idxLayout = mainContent.indexOf('"./styles/layout.css"');
  const idxApp = mainContent.indexOf('"./App"');

  assert.ok(idxTokens >= 0, "main.tsx must import ./styles/tokens.css");
  assert.ok(idxPrimitives >= 0, "main.tsx must import ./styles/primitives.css");
  assert.ok(idxLayout >= 0, "main.tsx must import ./styles/layout.css");
  assert.ok(idxApp >= 0, "main.tsx must import ./App");

  assert.ok(
    idxTokens < idxPrimitives && idxPrimitives < idxLayout && idxLayout < idxApp,
    "main.tsx must import tokens.css -> primitives.css -> layout.css before App so component CSS overrides base styles cleanly",
  );
});

test("colocated component CSS and base layers do not accumulate dead classes", () => {
  const codeFiles = walkFiles(SRC_DIR, [".ts", ".tsx"]);
  const allCode = codeFiles.map((f) => fs.readFileSync(f, "utf8")).join("\n");

  const checkedCss = walkFiles(SRC_DIR, [".css"]).filter((file) => {
    const rel = relSrc(file);
    return (
      rel.startsWith("components/") ||
      rel.startsWith("ui/") ||
      rel === "styles/primitives.css" ||
      rel === "styles/layout.css"
    );
  });

  // Dynamic state modifiers composed via template literals (e.g. `is-${status}`, `is-${mm.cls}`, `is-${provider}`).
  const DYNAMIC_MODIFIERS = new Set([
    "is-a",
    "is-d",
    "is-m",
    "is-r",
    "is-u",
    "is-wake",
    "is-record",
    "is-notify",
    "is-agy",
    "is-claude",
    "is-codex",
    "is-deepseek",
    "is-devin",
    "is-gemini",
    "is-google-ai-ultra",
    "is-grok",
    "is-kimi",
    "is-zai",
    // Runtime hover class added by Wails v3 native file-drop handler on [data-file-drop-target].
    "file-drop-target-active",
  ]);

  const dead: string[] = [];
  for (const file of checkedCss) {
    const rel = relSrc(file);
    const classes = extractCssClasses(fs.readFileSync(file, "utf8"));
    for (const cls of classes) {
      if (DYNAMIC_MODIFIERS.has(cls)) continue;
      const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(?<![a-zA-Z0-9_-])${escaped}(?![a-zA-Z0-9_-])`);
      if (!re.test(allCode)) {
        dead.push(`${rel}: .${cls}`);
      }
    }
  }
  assert.deepEqual(dead, [], `Unused CSS classes found:\n${dead.join("\n")}`);
});

test("settings modal scrollable bodies keep flex scroll container rules", () => {
  const modalCss = fs.readFileSync(
    path.join(SRC_DIR, "components/SettingsModal.css"),
    "utf8",
  );
  const bodyMatch = modalCss.match(/\.settings-body\s*\{([\s\S]*?)\}/);
  assert.ok(bodyMatch, "SettingsModal.css must define .settings-body");
  assert.match(bodyMatch[1], /flex:\s*1\b/);
  assert.match(bodyMatch[1], /min-height:\s*0\b/);
  assert.match(bodyMatch[1], /overflow-y:\s*(?:auto|scroll)\b/);

  const generalCss = fs.readFileSync(
    path.join(SRC_DIR, "components/GeneralSettingsTab.css"),
    "utf8",
  );
  assert.match(
    generalCss,
    /\.settings-body\.settings-body-general\s*\{/,
    "GeneralSettingsTab.css must override .settings-body spacing with higher specificity",
  );
});

test("composer editor, pills, and textareas prevent horizontal scrollbars", () => {
  const composerCss = fs.readFileSync(
    path.join(SRC_DIR, "components/Composer.css"),
    "utf8",
  );
  const editorMatch = composerCss.match(/\.rich-composer-editor\s*\{([\s\S]*?)\}/);
  assert.ok(editorMatch, "Composer.css must define .rich-composer-editor");
  assert.match(editorMatch[1], /overflow-x:\s*hidden\b/);
  assert.match(editorMatch[1], /overflow-wrap:\s*anywhere\b/);
  assert.match(editorMatch[1], /min-width:\s*0\b/);

  const pillMatch = composerCss.match(/\.composer-pill\s*\{([\s\S]*?)\}/);
  assert.ok(pillMatch, "Composer.css must define .composer-pill");
  assert.match(pillMatch[1], /max-width:\s*calc\(100%\s*-\s*2px\)/);

  const pillLabelMatch = composerCss.match(/\.composer-pill-label\s*\{([\s\S]*?)\}/);
  assert.ok(pillLabelMatch, "Composer.css must define .composer-pill-label");
  assert.match(pillLabelMatch[1], /overflow:\s*hidden\b/);
  assert.match(pillLabelMatch[1], /text-overflow:\s*ellipsis\b/);

  const textareaChecks: Array<[string, RegExp]> = [
    ["styles/primitives.css", /\.field textarea\s*\{([\s\S]*?)\}/],
    ["components/SchedulesView.css", /\.sched-prompt-ta\s*\{([\s\S]*?)\}/],
    ["components/LibraryView.css", /\.lib-textarea\s*\{([\s\S]*?)\}/],
    ["components/AccountsSettingsTab.css", /\.acct-textarea\s*\{([\s\S]*?)\}/],
  ];
  for (const [rel, re] of textareaChecks) {
    const css = fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
    const m = css.match(re);
    assert.ok(m, `${rel} must define ${re}`);
    assert.match(m[1], /overflow-x:\s*hidden\b/, `${rel} textarea must set overflow-x: hidden`);
    assert.match(m[1], /overflow-wrap:\s*anywhere\b/, `${rel} textarea must set overflow-wrap: anywhere`);
  }
});

test("every overflow-y scroll container explicitly declares overflow-x", () => {
  const cssFiles = walkFiles(SRC_DIR, [".css"]);
  const violations: string[] = [];
  for (const file of cssFiles) {
    const rel = relSrc(file);
    const clean = stripCssComments(fs.readFileSync(file, "utf8"));
    for (const m of clean.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
      const sel = m[1].replace(/\s+/g, " ").trim();
      const body = m[2];
      if (/\boverflow-y\s*:\s*(auto|scroll)\b/.test(body) && !/\boverflow-x\s*:/.test(body)) {
        violations.push(`${rel}: ${sel}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Rules with overflow-y: auto/scroll must explicitly declare overflow-x:\n${violations.join("\n")}`,
  );
});

test("primary vertical scroll panes reserve stable scrollbar width without WebKit scrollbar-gutter jump", () => {
  // WebKit/WKWebView has a bug where `overflow-y: auto; scrollbar-gutter: stable` combined with
  // custom `::-webkit-scrollbar` reserves the legacy 17px gutter when non-overflowing and snaps
  // to the custom width on overflow. Using `overflow-y: scroll` with transparent track yields a
  // true 0px layout shift in both Chromium and WKWebView.
  const stablePanes: Array<[string, RegExp, string]> = [
    ["components/Sidebar.css", /\.topic-list\s*\{([\s\S]*?)\}/, ".topic-list"],
    ["components/scene/ScenePanel.css", /\.scene-body\s*\{([\s\S]*?)\}/, ".scene-body"],
    ["components/chat/ChatPane.css", /\.timeline\s*\{([\s\S]*?)\}/, ".timeline"],
    ["components/InboxDrawer.css", /\.inbox-list\s*\{([\s\S]*?)\}/, ".inbox-list"],
    ["styles/works.css", /\.works-body\s*\{([\s\S]*?)\}/, ".works-body"],
    ["components/LibraryView.css", /\.lib-body\s*\{([\s\S]*?)\}/, ".lib-body"],
    ["components/UsagePage.css", /\.usage-scroll\s*\{([\s\S]*?)\}/, ".usage-scroll"],
    ["components/SettingsModal.css", /\.settings-body\s*\{([\s\S]*?)\}/, ".settings-body"],
  ];
  for (const [rel, re, label] of stablePanes) {
    const css = fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
    const m = css.match(re);
    assert.ok(m, `${rel} must define ${label}`);
    assert.match(
      m[1],
      /\boverflow-y:\s*scroll\b/,
      `${rel} ${label} must use overflow-y: scroll so expanding content never shifts layout width`,
    );
  }

  // Sidebar non-scrolling sections align with .topic-list's 6px scrollbar slot.
  const sidebarCss = fs.readFileSync(path.join(SRC_DIR, "components/Sidebar.css"), "utf8");
  assert.match(sidebarCss, /--sb-scroll-gutter:\s*6px\b/);
  assert.match(sidebarCss, /\.sidebar\s*>\s*:not\(\.sb-topic-list-wrap\)\s*\{[\s\S]*?margin-right:\s*var\(--sb-scroll-gutter\)/);
  assert.match(sidebarCss, /\.topic-list::-webkit-scrollbar\s*\{[\s\S]*?width:\s*6px\b/);

  // Guard against reintroducing `scrollbar-gutter: stable` alongside custom `::-webkit-scrollbar`.
  const primitivesCss = fs.readFileSync(path.join(SRC_DIR, "styles/primitives.css"), "utf8");
  assert.doesNotMatch(
    primitivesCss,
    /\bscrollbar-gutter:\s*stable\b/,
    "primitives.css must not use scrollbar-gutter: stable with custom ::-webkit-scrollbar (triggers 17px->6px jump in macOS WKWebView)",
  );
});

test("process step rows truncate long tool titles without overlapping right metadata", () => {
  const psCss = fs.readFileSync(
    path.join(SRC_DIR, "styles/process-steps.css"),
    "utf8",
  );
  const triggerMatch = psCss.match(/\.ps-row-trigger\s*\{([\s\S]*?)\}/);
  assert.ok(triggerMatch, "process-steps.css must define .ps-row-trigger");
  assert.match(triggerMatch[1], /min-width:\s*0\b/);
  assert.match(triggerMatch[1], /overflow:\s*hidden\b/);

  const verbMatch = psCss.match(/\.ps-verb\s*\{([\s\S]*?)\}/);
  assert.ok(verbMatch, "process-steps.css must define .ps-verb");
  assert.doesNotMatch(
    verbMatch[1],
    /flex-shrink:\s*0\b/,
    ".ps-verb must be able to shrink so long ACP/command tool titles cannot overflow past .ps-row-right",
  );
  assert.match(verbMatch[1], /min-width:\s*0\b/);
  assert.match(verbMatch[1], /white-space:\s*nowrap\b/);
  assert.match(verbMatch[1], /overflow:\s*hidden\b/);
  assert.match(verbMatch[1], /text-overflow:\s*ellipsis\b/);
});

test("lightbox & diagram canvases avoid flex-center overflow clipping and route through portaled LightboxShell", () => {
  const lbCss = fs.readFileSync(
    path.join(SRC_DIR, "components/markdown/MediaLightbox.css"),
    "utf8",
  );
  const stageMatch = lbCss.match(/\.md-zoom-stage\s*\{([\s\S]*?)\}/);
  assert.ok(stageMatch, "MediaLightbox.css must define .md-zoom-stage");
  assert.doesNotMatch(
    stageMatch[1],
    /\b(?:align-items|justify-content)\s*:\s*center\b/,
    ".md-zoom-stage must not flex-center overflowing content (use margin:auto on .md-zoom-pad)",
  );
  const padMatch = lbCss.match(/\.md-zoom-pad\s*\{([\s\S]*?)\}/);
  assert.ok(padMatch, "MediaLightbox.css must define .md-zoom-pad");
  assert.match(padMatch[1], /margin:\s*auto\b/);

  const mdCss = fs.readFileSync(path.join(SRC_DIR, "styles/markdown.css"), "utf8");
  const canvasMatch = mdCss.match(/\.md-mermaid-canvas,\s*\.md-svg-canvas\s*\{([\s\S]*?)\}/);
  assert.ok(canvasMatch, "markdown.css must define .md-mermaid-canvas, .md-svg-canvas");
  assert.doesNotMatch(
    canvasMatch[1],
    /\bjustify-content\s*:\s*center\b/,
    "inline mermaid/svg canvas must not flex justify-content:center on overflow-x:auto",
  );

  // All markdown lightboxes must go through MediaLightbox (createPortal to document.body).
  const mdDir = path.join(SRC_DIR, "components/markdown");
  for (const file of [
    "MermaidBlock.tsx",
    "CodeBlock.tsx",
    "FilePreviewModal.tsx",
    "HtmlVisualFrame.tsx",
    "TableBlock.tsx",
  ]) {
    const src = fs.readFileSync(path.join(mdDir, file), "utf8");
    assert.doesNotMatch(
      src,
      /className="md-lightbox-backdrop"/,
      `${file} should use LightboxShell/ZoomableLightbox instead of inline md-lightbox-backdrop`,
    );
  }
});

test("draft and chat composers share a single unified paper-card surface and geometry", () => {
  const composerTsx = fs.readFileSync(
    path.join(SRC_DIR, "components/Composer.tsx"),
    "utf8",
  );
  assert.doesNotMatch(
    composerTsx,
    /\bdraft-composer\b|\bdraft-editor\b|\bdraft-composer-foot\b/,
    "Composer.tsx must share .composer-box / .composer-editor / .composer-bar across draft and chat variants",
  );

  const composerCss = fs.readFileSync(
    path.join(SRC_DIR, "components/Composer.css"),
    "utf8",
  );
  assert.doesNotMatch(
    composerCss,
    /\.draft-composer\b|\.draft-editor\b|\.draft-composer-foot\b/,
    "Composer.css must not reintroduce divergent .draft-composer skin rules",
  );
  const boxMatch = composerCss.match(/^\.composer-box\s*\{([\s\S]*?)\}/m);
  assert.ok(boxMatch, "Composer.css must define .composer-box");
  assert.match(boxMatch[1], /border-radius:\s*14px\b/);
  assert.match(boxMatch[1], /background:\s*var\(--composer-surface\)/);
  assert.match(boxMatch[1], /box-shadow:\s*var\(--composer-shadow\)/);

  // Theme overrides on :root[...] .composer-box must only set CSS variables so
  // semantic state rings (.is-steerable / .is-multi-target) are never shadowed by specificity.
  for (const m of composerCss.matchAll(/:root\[[^\]]+\]\s+\.composer-box\s*\{([\s\S]*?)\}/g)) {
    assert.doesNotMatch(
      m[1],
      /\bbox-shadow\s*:/,
      "theme-scoped .composer-box overrides should set --composer-shadow* variables instead of box-shadow directly",
    );
  }

  const editorMatch = composerCss.match(/^\.composer-editor\s*\{([\s\S]*?)\}/m);
  assert.ok(editorMatch, "Composer.css must define .composer-editor");
  assert.match(editorMatch[1], /min-height:\s*48px\b/);

  const qdockCss = fs.readFileSync(
    path.join(SRC_DIR, "components/QueueDockPanel.css"),
    "utf8",
  );
  const trayMatch = qdockCss.match(/^\.qdock-tray\s*\{([\s\S]*?)\}/m);
  assert.ok(trayMatch, "QueueDockPanel.css must define .qdock-tray");
  assert.match(trayMatch[1], /border-radius:\s*14px\s+14px\s+0\s+0\b/);
});

test("library MCP and Skill rows stack agent chips below titles without dead-air squeeze", () => {
  const libCss = fs.readFileSync(
    path.join(SRC_DIR, "components/LibraryView.css"),
    "utf8",
  );
  const stackedMatch = libCss.match(/^\.lib-row\.is-stacked\s*\{([\s\S]*?)\}/m);
  assert.ok(stackedMatch, "LibraryView.css must define .lib-row.is-stacked");
  assert.match(stackedMatch[1], /flex-direction:\s*column\b/);

  const nameLineMatch = libCss.match(/^\.lib-name-line\s*\{([\s\S]*?)\}/m);
  assert.ok(nameLineMatch, "LibraryView.css must define .lib-name-line");
  assert.match(nameLineMatch[1], /flex-wrap:\s*wrap\b/);

  const agentsCss = fs.readFileSync(
    path.join(SRC_DIR, "components/library/LibraryAgentIcons.css"),
    "utf8",
  );
  const agentsMatch = agentsCss.match(/^\.lib-agents\s*\{([\s\S]*?)\}/m);
  assert.ok(agentsMatch, "LibraryAgentIcons.css must define .lib-agents");
  assert.match(agentsMatch[1], /flex-wrap:\s*wrap\b/);
  assert.doesNotMatch(
    agentsCss,
    /--lib-stack|flex-wrap:\s*nowrap/,
    "LibraryAgentIcons.css must not reintroduce translate-stacked nowrap dead air",
  );

  const mcpTabTsx = fs.readFileSync(
    path.join(SRC_DIR, "components/library/McpTab.tsx"),
    "utf8",
  );
  const skillsTabTsx = fs.readFileSync(
    path.join(SRC_DIR, "components/library/SkillsTab.tsx"),
    "utf8",
  );
  assert.match(mcpTabTsx, /lib-row is-stacked lib-mcp-row/);
  assert.match(skillsTabTsx, /lib-row is-stacked lib-skill-row/);
  assert.match(mcpTabTsx, /className="lib-row-foot"/);
  assert.match(skillsTabTsx, /className="lib-row-foot"/);
});

const LEFT_ACCENT_STRIPE_CSS_RE =
  /(?:border-left|border-inline-start)(?:-width)?\s*:[^;{}]*(?<![\d.])(?:[2-9]\d*|\d{2,})(?:\.\d+)?px\b|box-shadow\s*:[^;{}]*inset\s+(?<![\d.])(?:[2-9]\d*|\d{2,})(?:\.\d+)?px\s+0\b/i;

const LEFT_ACCENT_STRIPE_INLINE_RE =
  /\b(?:borderLeft|borderInlineStart)(?:Width)?\s*:\s*["']?[^"',}]*(?<![\d.])(?:[2-9]\d*|\d{2,})(?:\.\d+)?px\b/i;

// Only semantic Markdown blockquote is allowed to carry a left vertical bar.
const ALLOWED_LEFT_STRIPE_RULES = new Set([
  "styles/markdown.css::.md-root blockquote",
]);

test("style guard: disallow left vertical accent stripes across web/src (blockquote only)", () => {
  // Self-check regex against synthetic positive and negative edge cases.
  for (const bad of [
    "border-left: 3px solid var(--blue);",
    "border-left: solid 2.5px var(--hairline-strong);",
    "border-inline-start: 2px solid var(--amber);",
    "border-left-width: 4px;",
    "box-shadow: inset 2px 0 0 var(--blue);",
    "box-shadow: 0 1px 2px rgba(0,0,0,0.05), inset 3px 0 0 #d94343;",
  ]) {
    assert.match(bad, LEFT_ACCENT_STRIPE_CSS_RE, `guard regex must catch: ${bad}`);
  }
  for (const ok of [
    "border-left: 1px solid var(--hairline);",
    "border-left: 1.5px solid var(--hairline);",
    "box-shadow: inset 0 2px 0 var(--blue);",
    "box-shadow: inset 0 0 0 1px var(--hairline);",
  ]) {
    assert.doesNotMatch(ok, LEFT_ACCENT_STRIPE_CSS_RE, `guard regex must allow: ${ok}`);
  }

  const violations: string[] = [];

  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const rel = relSrc(file);
    const clean = stripCssComments(fs.readFileSync(file, "utf8"));
    for (const m of clean.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
      const sel = m[1].replace(/\s+/g, " ").trim();
      const body = m[2];
      if (!LEFT_ACCENT_STRIPE_CSS_RE.test(body)) continue;
      if (ALLOWED_LEFT_STRIPE_RULES.has(`${rel}::${sel}`)) continue;
      const matched = body
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => LEFT_ACCENT_STRIPE_CSS_RE.test(line));
      violations.push(`${rel} (${sel}): ${matched.join(" | ")}`);
    }
  }

  for (const file of walkFiles(SRC_DIR, [".ts", ".tsx"])) {
    const rel = relSrc(file);
    const lines = fs.readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (LEFT_ACCENT_STRIPE_INLINE_RE.test(lines[i])) {
        violations.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    "Disallowed left accent stripe detected (only standard Markdown blockquote is exempt; use soft neutral surface washes instead):\n" +
      violations.join("\n"),
  );
});

test("CSS guard: disallow flex containers with text-overflow: ellipsis (CSS spec ignores ellipsis on flex)", () => {
  const violations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const rel = relSrc(file);
    const clean = stripCssComments(fs.readFileSync(file, "utf8"));
    for (const m of clean.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
      const sel = m[1].replace(/\s+/g, " ").trim();
      const body = m[2];
      if (/\btext-overflow\s*:\s*ellipsis\b/.test(body) && /\bdisplay\s*:\s*(inline-)?flex\b/.test(body)) {
        violations.push(`${rel}: ${sel}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    "text-overflow: ellipsis does not work on display: flex/inline-flex containers; move ellipsis to an inner block/inline-block span or switch to inline-block:\n" +
      violations.join("\n"),
  );
});

test("member rows stack display name above model label without single-line collision", () => {
  const settingsCss = fs.readFileSync(
    path.join(SRC_DIR, "components/SettingsModal.css"),
    "utf8",
  );
  const txtMatch = settingsCss.match(/\.member-list-txt\s*\{([\s\S]*?)\}/);
  assert.ok(txtMatch, "SettingsModal.css must define .member-list-txt");
  assert.match(txtMatch[1], /flex-direction:\s*column\b/);
  assert.match(txtMatch[1], /min-width:\s*0\b/);

  const leadCss = fs.readFileSync(path.join(SRC_DIR, "ui/LeadRoster.css"), "utf8");
  const leadRowMatch = leadCss.match(/\.proj-pop-item\.lead-pop-member-row\s*\{([\s\S]*?)\}/);
  assert.ok(leadRowMatch, "LeadRoster.css must define .proj-pop-item.lead-pop-member-row");
  assert.match(leadRowMatch[1], /height:\s*auto\b/);

  const mentionCss = fs.readFileSync(
    path.join(SRC_DIR, "components/composer/MemberMentionPicker.css"),
    "utf8",
  );
  const popNameMatch = mentionCss.match(/\.member-pop-name\s*\{([\s\S]*?)\}/);
  assert.ok(popNameMatch, "MemberMentionPicker.css must define .member-pop-name");
  assert.match(popNameMatch[1], /text-overflow:\s*ellipsis\b/);
  assert.match(popNameMatch[1], /min-width:\s*0\b/);
});

function parsePxPadding(ruleBody: string): [number, number, number, number] | null {
  const m = ruleBody.match(/\bpadding\s*:\s*([^;]+);/);
  if (!m) return null;
  const parts = m[1].trim().split(/\s+/).map((tok) => {
    const n = /^(\d+(?:\.\d+)?)(?:px)?$/.exec(tok);
    return n ? Number(n[1]) : Number.NaN;
  });
  if (parts.some((v) => Number.isNaN(v))) return null;
  if (parts.length === 1) return [parts[0], parts[0], parts[0], parts[0]];
  if (parts.length === 2) return [parts[0], parts[1], parts[0], parts[1]];
  if (parts.length === 3) return [parts[0], parts[1], parts[2], parts[1]];
  if (parts.length === 4) return [parts[0], parts[1], parts[2], parts[3]];
  return null;
}

test("CSS guard: mobile selection rings use inset shadows and scrollable strips reserve shadow/badge bleed", () => {
  const insetChecks: Array<[string, RegExp, string]> = [
    ["components/mobile/MobileRelayApp.css", /\.m-proj-pick-item\.is-selected\s*\{([\s\S]*?)\}/, ".m-proj-pick-item.is-selected"],
    ["components/mobile/MobileRelayApp.css", /\.m-lead-avatar-cell\.is-picked\s*\{([\s\S]*?)\}/, ".m-lead-avatar-cell.is-picked"],
    ["components/mobile/MobileComposer.css", /\.m-effort-agent-tab\.is-active\s*\{([\s\S]*?)\}/, ".m-effort-agent-tab.is-active"],
    ["components/mobile/MobileComposer.css", /\.m-effort-pill\.is-active\s*\{([\s\S]*?)\}/, ".m-effort-pill.is-active"],
  ];
  for (const [rel, re, label] of insetChecks) {
    const css = fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
    const m = css.match(re);
    assert.ok(m, `${rel} must define ${label}`);
    assert.match(
      m[1],
      /\bbox-shadow\s*:[^;]*\binset\b/,
      `${rel} ${label} must use an inset box-shadow so scroll/overflow containers never clip its edges`,
    );
  }

  const stripPaddingChecks: Array<[string, RegExp, string, [number, number, number, number]]> = [
    ["components/mobile/MobileRelayApp.css", /\.m-dev-pills\s*\{([\s\S]*?)\}/, ".m-dev-pills", [2, 2, 3, 2]],
    ["components/mobile/MobileComposer.css", /\.m-inline-mentions\s*\{([\s\S]*?)\}/, ".m-inline-mentions", [2, 2, 3, 2]],
    ["components/mobile/MobileComposer.css", /\.m-effort-agent-tabs\s*\{([\s\S]*?)\}/, ".m-effort-agent-tabs", [2, 2, 3, 2]],
    ["components/mobile/MobileComposer.css", /\.m-att-strip\s*\{([\s\S]*?)\}/, ".m-att-strip", [5, 5, 3, 2]],
    ["components/UsagePage.css", /\.usage-heat-scroll\s*\{([\s\S]*?)\}/, ".usage-heat-scroll", [3, 3, 4, 3]],
  ];
  for (const [rel, re, label, minPad] of stripPaddingChecks) {
    const css = fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
    const m = css.match(re);
    assert.ok(m, `${rel} must define ${label}`);
    const pad = parsePxPadding(m[1]);
    assert.ok(pad, `${rel} ${label} must declare shorthand px padding to avoid clipping outer shadows/outlines/badges`);
    const sides = ["top", "right", "bottom", "left"] as const;
    for (let i = 0; i < 4; i += 1) {
      assert.ok(
        pad[i] >= minPad[i],
        `${rel} ${label} padding-${sides[i]} (${pad[i]}px) must be >= ${minPad[i]}px to prevent overflow clipping`,
      );
    }
  }
});

test("chat topbar breadcrumb shrinks cleanly without overlapping right controls on narrow panes", () => {
  const layoutCss = fs.readFileSync(path.join(SRC_DIR, "styles/layout.css"), "utf8");
  const chatPaneCss = fs.readFileSync(path.join(SRC_DIR, "components/chat/ChatPane.css"), "utf8");

  const topbarMatch = layoutCss.match(/\.chat-topbar\s*\{([\s\S]*?)\}/);
  assert.ok(topbarMatch, "layout.css must define .chat-topbar");
  assert.match(topbarMatch[1], /container-type\s*:\s*inline-size/, ".chat-topbar must declare container-type: inline-size");
  assert.match(topbarMatch[1], /container-name\s*:\s*chat-topbar/, ".chat-topbar must declare container-name: chat-topbar");

  const repoWrapMatch = chatPaneCss.match(/\.crumb-repo-wrap\s*\{([\s\S]*?)\}/);
  assert.ok(repoWrapMatch, "ChatPane.css must define .crumb-repo-wrap");
  assert.doesNotMatch(
    repoWrapMatch[1],
    /flex-shrink\s*:\s*0/,
    ".crumb-repo-wrap must shrink on narrow panes instead of overflowing into .chat-topbar-right",
  );
  assert.match(repoWrapMatch[1], /min-width\s*:\s*0/, ".crumb-repo-wrap must declare min-width: 0");

  const repoBtnMatch = chatPaneCss.match(/\.crumb-repo-btn\s*\{([\s\S]*?)\}/);
  assert.ok(repoBtnMatch, "ChatPane.css must define .crumb-repo-btn");
  assert.match(repoBtnMatch[1], /max-width\s*:\s*100%/, ".crumb-repo-btn must stay bounded by .crumb-repo-wrap");
});

const USER_SELECT_AUTO_CSS_RE = /\b(?:-webkit-)?user-select\s*:\s*auto\b/i;
const USER_SELECT_ENABLE_CSS_RE = /(?:^|[;\s])user-select\s*:\s*(text|all)\b/i;
const CURSOR_TEXT_CSS_RE = /\bcursor\s*:\s*text\b/i;
const INLINE_USER_SELECT_AUTO_RE = /\b(?:WebkitUserSelect|userSelect)\s*:\s*["']auto["']/;
const INLINE_CURSOR_TEXT_RE = /\bcursor\s*:\s*["']text["']/;

// UI chrome selector tokens that must never opt into `user-select: text/all`
// (prevents accidental I-beam cursor / blue drag-selection on topbars, badges, rows, buttons, etc.).
const UI_CHROME_SELECTOR_RE =
  /(?:\.|[-_])(?:topbar|titlebar|header|sidebar|nav|rail|status|badge|crumb|toolbar|popover|menu|tab|tabs|subtab|btn|button|dot|count|row)(?=$|[-_.\s:>+~[,])/i;

// Explicit narrow allowlist for atomic or click-to-edit controls.
const ALLOWED_USER_SELECT_CHROME_RULES = new Set<string>([
  "components/Composer.css::.composer-pill",
]);

const ALLOWED_CURSOR_TEXT_RULES = new Set<string>([
  "styles/layout.css::.title-btn",
  "components/Composer.css::.rich-composer-editor",
  "ui/LeadRoster.css::.endless-goal-read",
]);

test("CSS guard: desktop default-deny text selection contract on root and selectable content", () => {
  const tokensCss = stripCssComments(
    fs.readFileSync(path.join(SRC_DIR, "styles/tokens.css"), "utf8"),
  );

  const rootMatch = tokensCss.match(/html,\s*body,\s*#root\s*\{([\s\S]*?)\}/);
  assert.ok(rootMatch, "tokens.css must define html, body, #root");
  assert.match(rootMatch[1], /\buser-select\s*:\s*none\b/);
  assert.match(rootMatch[1], /-webkit-user-select\s*:\s*none\b/);
  assert.match(rootMatch[1], /\bcursor\s*:\s*default\b/);

  const buttonMatch = tokensCss.match(/(?:^|\n)button\s*\{([\s\S]*?)\}/);
  assert.ok(buttonMatch, "tokens.css must define button base rule");
  assert.match(buttonMatch[1], /\bcursor\s*:\s*pointer\b/);
  assert.match(buttonMatch[1], /\buser-select\s*:\s*none\b/);
  assert.match(buttonMatch[1], /-webkit-user-select\s*:\s*none\b/);

  const editableMatch = tokensCss.match(
    /input,\s*textarea,\s*\[contenteditable\]:not\(\[contenteditable="false"\]\),\s*pre\s*\{([\s\S]*?)\}/,
  );
  assert.ok(
    editableMatch,
    "tokens.css must globally enable text selection on input, textarea, editable, and pre elements",
  );
  assert.match(editableMatch[1], /\buser-select\s*:\s*text\b/);
  assert.match(editableMatch[1], /-webkit-user-select\s*:\s*text\b/);
  assert.match(editableMatch[1], /\bcursor\s*:\s*auto\b/);

  // Guard core readable/copyable surfaces so refactors never accidentally make chat/code unselectable.
  const requiredSelectable: Array<[string, RegExp, string]> = [
    ["styles/markdown.css", /(?:^|\n)\.md-root\s*\{([\s\S]*?)\}/, ".md-root"],
    ["styles/markdown.css", /(?:^|\n)\.md-file-code\s*\{([\s\S]*?)\}/, ".md-file-code"],
    ["components/CenterTabViewer.css", /(?:^|\n)\.git-diff-code\s*\{([\s\S]*?)\}/, ".git-diff-code"],
    ["components/chat/ChatPane.css", /(?:^|\n)\.msg-user\s*\{([\s\S]*?)\}/, ".msg-user"],
    ["styles/primitives.css", /(?:^|\n)\.msg-error\s*\{([\s\S]*?)\}/, ".msg-error"],
    ["styles/process-steps.css", /(?:^|\n)\.ps-think-body\s*\{([\s\S]*?)\}/, ".ps-think-body"],
    ["components/mobile/MobileMessageItem.css", /(?:^|\n)\.m-msg-user\s*\{([\s\S]*?)\}/, ".m-msg-user"],
    ["components/mobile/MobileMessageItem.css", /(?:^|\n)\.m-msg-body\s*\{([\s\S]*?)\}/, ".m-msg-body"],
  ];
  for (const [rel, re, label] of requiredSelectable) {
    const css = stripCssComments(fs.readFileSync(path.join(SRC_DIR, rel), "utf8"));
    const m = css.match(re);
    assert.ok(m, `${rel} must define ${label}`);
    assert.match(m[1], /\buser-select\s*:\s*text\b/, `${rel} ${label} must stay selectable`);
    assert.match(m[1], /-webkit-user-select\s*:\s*text\b/, `${rel} ${label} must set -webkit-user-select: text`);
    assert.match(m[1], /\bcursor\s*:\s*auto\b/, `${rel} ${label} must set cursor: auto`);
  }
});

test("CSS guard: prevent unintended text-select and I-beam cursor leakage on UI chrome", () => {
  // Self-check regexes against synthetic violation & valid cases.
  assert.match("user-select: auto;", USER_SELECT_AUTO_CSS_RE);
  assert.match("-webkit-user-select: auto;", USER_SELECT_AUTO_CSS_RE);
  assert.doesNotMatch("user-select: none;", USER_SELECT_AUTO_CSS_RE);
  assert.match("cursor: text;", CURSOR_TEXT_CSS_RE);
  assert.doesNotMatch("cursor: auto;", CURSOR_TEXT_CSS_RE);
  assert.match(".comp-topbar-status", UI_CHROME_SELECTOR_RE);
  assert.match(".plg-row.is-static", UI_CHROME_SELECTOR_RE);
  assert.match(".tab-bar", UI_CHROME_SELECTOR_RE);
  assert.match(".foo-btn", UI_CHROME_SELECTOR_RE);
  assert.doesNotMatch(".md-root", UI_CHROME_SELECTOR_RE);
  assert.doesNotMatch(".data-field-val", UI_CHROME_SELECTOR_RE);
  assert.doesNotMatch(".data-metrics-table td", UI_CHROME_SELECTOR_RE);
  assert.match('style={{ userSelect: "auto" }}', INLINE_USER_SELECT_AUTO_RE);
  assert.match('style={{ cursor: "text" }}', INLINE_CURSOR_TEXT_RE);

  const violations: string[] = [];

  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const rel = relSrc(file);
    const clean = stripCssComments(fs.readFileSync(file, "utf8"));
    for (const m of clean.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
      const sel = m[1].replace(/\s+/g, " ").trim();
      const body = m[2];
      const key = `${rel}::${sel}`;

      if (USER_SELECT_AUTO_CSS_RE.test(body)) {
        violations.push(`${key}: disallowed user-select: auto (root is default-deny; opt in with user-select: text)`);
      }

      const enableMatch = USER_SELECT_ENABLE_CSS_RE.exec(body);
      if (enableMatch) {
        const mode = enableMatch[1].toLowerCase();
        const webkitRe = new RegExp(`-webkit-user-select\\s*:\\s*${mode}\\b`, "i");
        if (!webkitRe.test(body)) {
          violations.push(`${key}: user-select: ${mode} must pair with -webkit-user-select: ${mode} for WKWebView`);
        }
        const allowedCursor =
          mode === "all"
            ? /\bcursor\s*:\s*(auto|text|default)\b/i
            : /\bcursor\s*:\s*(auto|text)\b/i;
        if (!allowedCursor.test(body)) {
          violations.push(`${key}: user-select: ${mode} must declare cursor: auto (root sets cursor: default)`);
        }
        if (UI_CHROME_SELECTOR_RE.test(sel) && !ALLOWED_USER_SELECT_CHROME_RULES.has(key)) {
          violations.push(
            `${key}: UI chrome selector must not enable user-select: ${mode}; move selection to the inner content element`,
          );
        }
      }

      if (CURSOR_TEXT_CSS_RE.test(body) && !ALLOWED_CURSOR_TEXT_RULES.has(key)) {
        violations.push(
          `${key}: disallowed cursor: text (use user-select: text + cursor: auto on readable content, or add click-to-edit controls to allowlist)`,
        );
      }
    }
  }

  for (const file of walkFiles(SRC_DIR, [".ts", ".tsx"])) {
    const rel = relSrc(file);
    const lines = fs.readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (INLINE_USER_SELECT_AUTO_RE.test(lines[i])) {
        violations.push(`${rel}:${i + 1}: disallowed inline userSelect: "auto"`);
      }
      if (INLINE_CURSOR_TEXT_RE.test(lines[i])) {
        violations.push(`${rel}:${i + 1}: disallowed inline cursor: "text"`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    "UI text-selection / cursor guard violations detected:\n" + violations.join("\n"),
  );
});

test("settings/accounts flex scroll panes keep flex-shrink: 0, valid button classes, and transparent Codex SVG", () => {
  const shrinkChecks: Array<[string, RegExp, string]> = [
    ["components/AccountsSettingsTab.css", /\.acct-rail-scroll\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0\b/, ".acct-rail-scroll > *"],
    ["components/AccountsSettingsTab.css", /\.acct-body\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0\b/, ".acct-body > *"],
    ["components/AccountsSettingsTab.css", /\.acct-submodal-body\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0\b/, ".acct-submodal-body > *"],
    ["components/SettingsModal.css", /\.member-split-scroll\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0\b/, ".member-split-scroll > *"],
    ["components/SettingsModal.css", /\.member-detail-scroll\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0\b/, ".member-detail-scroll > *"],
    ["components/SettingsModal.css", /\.member-discovered-list\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0\b/, ".member-discovered-list > *"],
    ["styles/primitives.css", /\.custom-pop\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0\b/, ".custom-pop > *"],
  ];
  for (const [rel, re, label] of shrinkChecks) {
    const css = fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
    assert.match(css, re, `${rel} must protect ${label} with flex-shrink: 0`);
  }

  const loginTsx = fs.readFileSync(path.join(SRC_DIR, "ui/HarnessLoginModal.tsx"), "utf8");
  assert.doesNotMatch(loginTsx, /className="[^"]*\bbtn-(?:primary|ghost)\b/, "HarnessLoginModal must use 'btn primary' / 'btn ghost'");

  for (const rel of [
    "components/AccountsSettingsTab.tsx",
    "components/accounts/AccountsRail.tsx",
    "components/accounts/PlatformAccountsWorkspace.tsx",
    "components/accounts/AccountCard.tsx",
    "components/accounts/AccountManageDrawer.tsx",
    "components/accounts/AccountQuotaBlocks.tsx",
    "components/accounts/AddAccountModal.tsx",
    "components/accounts/OAuthLoginFlowPanel.tsx",
    "components/accounts/APIProviderWorkspace.tsx",
  ]) {
    const tsx = fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
    assert.doesNotMatch(tsx, /className="[^"]*\bbtn(?:\s+(?:primary|ghost))?\s+sm\b/, `${rel} must use 'btn-sm' instead of 'sm'`);
  }

  const primitivesCss = stripCssComments(fs.readFileSync(path.join(SRC_DIR, "styles/primitives.css"), "utf8"));
  const btnRule = primitivesCss.match(/(?:^|\n)\.btn\s*\{([\s\S]*?)\}/);
  assert.ok(btnRule, "primitives.css must define .btn");
  assert.match(btnRule[1], /\bline-height\s*:\s*1\b/, ".btn must set line-height: 1 so CJK labels stay vertically centered with icons");
  const btnSmRule = primitivesCss.match(/(?:^|\n)\.btn\.btn-sm\s*\{([\s\S]*?)\}/);
  assert.ok(btnSmRule, "primitives.css must define .btn.btn-sm");
  assert.match(btnSmRule[1], /\bmin-height\s*:\s*28px\b/);
  assert.match(btnSmRule[1], /\bpadding\s*:\s*0\s+11px\b/);
  const segBtnRule = primitivesCss.match(/(?:^|\n)\.seg-btn\s*\{([\s\S]*?)\}/);
  assert.ok(segBtnRule, "primitives.css must define .seg-btn");
  assert.match(segBtnRule[1], /\bline-height\s*:\s*1\b/, ".seg-btn must set line-height: 1 so segmented labels stay vertically centered");

  const settingsModalCss = stripCssComments(fs.readFileSync(path.join(SRC_DIR, "components/SettingsModal.css"), "utf8"));
  assert.doesNotMatch(
    settingsModalCss,
    /\.settings-content\s+\.btn:not\(\.xs\)\s*\{/,
    "SettingsModal.css must not let .settings-content .btn:not(.xs) override .btn.btn-sm",
  );
  assert.match(
    settingsModalCss,
    /\.settings-content\s+\.btn:not\(\.btn-sm\)\s*\{/,
    "SettingsModal.css must only scale non-compact .btn inside .settings-content",
  );

  // Guard: no reintroduction of fragmented button families or hand-rolled segmented controls outside primitives.css.
  const FORBIDDEN_BTN_RE =
    /\.(?:btn\.xs|btn\.danger-ghost|lib-btn|friends-btn|sched-btn|cli-btn-soft|agent-profile-empty-btn|[a-z0-9-]+-btn-(?:primary|ghost))(?=$|[^a-zA-Z0-9_-])/;
  const FORBIDDEN_SEG_RE =
    /\.(?:theme-seg(?:-btn)?|plg-seg(?:-btn)?|devices-seg(?:-btn)?|data-mode-seg|inbox-seg(?:-btn)?|works-seg|sched-seg|ws-seg(?:-btn)?|m-seg(?:-btn)?|center-viewer-seg(?:-btn)?|acct-seg(?:-btn)?|comp-seg(?:-btn)?|[a-z0-9-]+-seg-btn)(?=$|[^a-zA-Z0-9_-])/;
  const styleViolations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const rel = relSrc(file);
    if (rel === "styles/primitives.css") continue;
    const withoutDecls = stripCssComments(fs.readFileSync(file, "utf8")).replace(/\{[^{}]*\}/g, "{}");
    const btnHit = withoutDecls.match(FORBIDDEN_BTN_RE);
    if (btnHit) styleViolations.push(`${rel}: duplicate button selector ${btnHit[0]} (use .btn / .btn-sm from primitives.css)`);
    const segHit = withoutDecls.match(FORBIDDEN_SEG_RE);
    if (segHit) styleViolations.push(`${rel}: duplicate segmented selector ${segHit[0]} (use .seg / .seg-btn from primitives.css)`);
  }
  assert.deepEqual(styleViolations, [], styleViolations.join("\n"));

  const codexSvg = fs.readFileSync(path.join(SRC_DIR, "assets/agent-icons/codex-color.svg"), "utf8");
  assert.doesNotMatch(codexSvg, /fill="#fff"/i, "codex-color.svg must not embed an opaque white background box");
});

test("text sizes follow interface or content preferences", () => {
  for (const file of walkFiles(SRC_DIR, [".css"])) {
    assert.doesNotMatch(stripCssComments(fs.readFileSync(file, "utf8")), /\bfont-size\s*:\s*[\d.]+px\b/i, relSrc(file));
  }
});

test("HTML thumbnail scale follows the measured container", () => {
  for (const file of ["styles/works.css", "components/NewTopicDraft.css"]) {
    const css = fs.readFileSync(path.join(SRC_DIR, file), "utf8");
    assert.doesNotMatch(css, /\.work-html-thumb-frame\b[^{}]*\{[^{}]*transform\s*:\s*scale\(\s*[\d.]/i, file);
  }
});

test("CSS guard: custom-pop primitives and menu rows prevent long-text wrap overflow", () => {
  const primitives = stripCssComments(fs.readFileSync(path.join(SRC_DIR, "styles/primitives.css"), "utf8"));
  const popRule = primitives.match(/(?:^|\n)\.custom-pop\s*\{([\s\S]*?)\}/);
  assert.ok(popRule, "primitives.css must define .custom-pop");
  assert.match(popRule[1], /\bmax-width\s*:\s*calc\(100vw\s*-/, ".custom-pop must clamp max-width to viewport");

  const popItemRule = primitives.match(/(?:^|\n)\.custom-pop-item\s*\{([\s\S]*?)\}/);
  assert.ok(popItemRule, "primitives.css must define .custom-pop-item");
  assert.match(popItemRule[1], /\bmin-height\s*:/, ".custom-pop-item must use min-height instead of rigid height");
  assert.doesNotMatch(popItemRule[1], /(?<![a-z-])height\s*:\s*\d+px/, ".custom-pop-item must not hardcode fixed height");

  const popLabelRule = primitives.match(/(?:^|\n)\.custom-pop-label\s*\{([\s\S]*?)\}/);
  assert.ok(popLabelRule, "primitives.css must define .custom-pop-label");
  assert.match(popLabelRule[1], /\bmin-width\s*:\s*0\b/);
  assert.match(popLabelRule[1], /\btext-overflow\s*:\s*ellipsis\b/);
  assert.match(popLabelRule[1], /\bwhite-space\s*:\s*nowrap\b/);

  const popMetaRule = primitives.match(/(?:^|\n)\.custom-pop-meta\s*\{([\s\S]*?)\}/);
  assert.ok(popMetaRule, "primitives.css must define .custom-pop-meta");
  assert.match(popMetaRule[1], /\bflex-shrink\s*:\s*0\b/);
  assert.match(popMetaRule[1], /\bwhite-space\s*:\s*nowrap\b/);

  const tooltipCss = stripCssComments(fs.readFileSync(path.join(SRC_DIR, "ui/GlobalTooltip.css"), "utf8"));
  assert.match(
    tooltipCss,
    /\.clowder-tooltip\s*\{[\s\S]*?\bmax-width\s*:\s*min\([^)]*100vw/,
    "GlobalTooltip must clamp max-width to viewport width",
  );

  // Menu/popover rows across all stylesheets must not combine rigid small height with unrestricted wrapping.
  const MENU_ROW_RE = /\.[a-z0-9-]*(?:pop|menu|ctx|opt|sort)-(?:item|opt|row|action)\b/i;
  const menuViolations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const rel = relSrc(file);
    const css = stripCssComments(fs.readFileSync(file, "utf8"));
    const blockRe = /([^{}@]+)\{([^{}]+)\}/g;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(css))) {
      const sel = m[1].trim().replace(/\s+/g, " ");
      const body = m[2];
      if (!MENU_ROW_RE.test(sel)) continue;
      const hm = body.match(/(?<![a-z-])height\s*:\s*(\d+(?:\.\d+)?)px/);
      if (!hm) continue;
      const h = parseFloat(hm[1]);
      if (h >= 22 && h <= 42 && !/white-space\s*:\s*nowrap/.test(body)) {
        menuViolations.push(`${rel}: ${sel} sets rigid height:${h}px without white-space: nowrap (use min-height or nowrap)`);
      }
    }
  }
  assert.deepEqual(menuViolations, [], menuViolations.join("\n"));
});

test("TSX/CSS guard: disallow bare flex:1 text spans and narrow fixed-width custom-pop menus", () => {
  const bareFlexViolations: string[] = [];
  const fixedPopViolations: string[] = [];

  for (const file of walkFiles(SRC_DIR, [".tsx"])) {
    const rel = relSrc(file);
    const content = fs.readFileSync(file, "utf8");
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      // Disallow non-self-closing <span style={{ flex: 1 ... }}> text slots without minWidth: 0.
      if (
        /<span\b[^>]*style=\{\{[^}]*\bflex:\s*1\b[^}]*\}\}[^>]*>(?!\s*$|\s*<\/span>)/.test(line) ||
        (/<span\b[^>]*style=\{\{[^}]*\bflex:\s*1\b[^}]*\}\}[^>]*>$/.test(line) && !/\/>\s*$/.test(line))
      ) {
        if (!/minWidth\s*:\s*0/.test(line)) {
          bareFlexViolations.push(`${rel}:${i + 1}: ${line.trim()}`);
        }
      }
    }

    // Disallow narrow hardcoded inline width on className="custom-pop ..." containers.
    const popInlineRe = /className="[^"]*\bcustom-pop\b[^"]*"[\s\S]{0,120}?style=\{\{[^}]*\bwidth:\s*(\d+)\b/g;
    let pm: RegExpExecArray | null;
    while ((pm = popInlineRe.exec(content))) {
      fixedPopViolations.push(`${rel}: custom-pop hardcodes inline width: ${pm[1]} (use min-width + max-width CSS class)`);
    }
  }

  assert.deepEqual(
    bareFlexViolations,
    [],
    `Use .custom-pop-label or a class with min-width:0 + truncation instead of bare <span style={{ flex: 1 }}>:\n${bareFlexViolations.join("\n")}`,
  );
  assert.deepEqual(fixedPopViolations, [], fixedPopViolations.join("\n"));

  const settingsCss = stripCssComments(fs.readFileSync(path.join(SRC_DIR, "components/SettingsModal.css"), "utf8"));
  for (const cls of [".member-add-pop", ".member-harness-pop", ".member-acct-pop"]) {
    const escaped = cls.replace(".", "\\.");
    const rule = settingsCss.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([\\s\\S]*?)\\}`));
    assert.ok(rule, `SettingsModal.css must define ${cls}`);
    assert.match(rule[1], /\bmin-width\s*:/, `${cls} must use elastic min-width`);
    assert.match(rule[1], /\bmax-width\s*:/, `${cls} must clamp max-width`);
    assert.doesNotMatch(rule[1], /(?<![a-z-])width\s*:\s*\d+px/, `${cls} must not lock width to a fixed px value`);
  }
});

test("account quota window uses pure white card surface with hairline split (no nested subtle slab)", () => {
  const css = stripCssComments(
    fs.readFileSync(path.join(SRC_DIR, "components/AccountsSettingsTab.css"), "utf8"),
  );
  const groupRule = css.match(/(?:^|\n)\.acct-q-group\s*\{([\s\S]*?)\}/);
  assert.ok(groupRule, "AccountsSettingsTab.css must define .acct-q-group");
  assert.doesNotMatch(
    groupRule[1],
    /\bbackground(?:-color)?\s*:/,
    ".acct-q-group must sit directly on --card without a solid nested background slab",
  );

  const cardMainRule = css.match(/(?:^|\n)\.acct-card-main\s*\{([\s\S]*?)\}/);
  assert.ok(cardMainRule, "AccountsSettingsTab.css must define .acct-card-main");
  assert.match(
    cardMainRule[1],
    /\bcontainer(?:-type)?\s*:[^;]*inline-size/,
    ".acct-card-main must establish an inline-size container so @container collapses narrow 2-col quota grids",
  );

  const headRule = css.match(/(?:^|\n)\.acct-q-head\s*\{([\s\S]*?)\}/);
  const resetRule = css.match(/(?:^|\n)\.acct-q-reset\s*\{([\s\S]*?)\}/);
  assert.ok(headRule && resetRule, "AccountsSettingsTab.css must define .acct-q-head and .acct-q-reset");
  const headRem = parseFloat(headRule[1].match(/font-size\s*:\s*([\d.]+)rem/)?.[1] ?? "0");
  const resetRem = parseFloat(resetRule[1].match(/font-size\s*:\s*([\d.]+)rem/)?.[1] ?? "99");
  assert.ok(
    resetRem < headRem,
    `.acct-q-reset (${resetRem}rem) must be smaller than .acct-q-head (${headRem}rem)`,
  );

  const tsx = [
    "components/AccountsSettingsTab.tsx",
    "components/accounts/AccountQuotaBlocks.tsx",
  ]
    .map((rel) => fs.readFileSync(path.join(SRC_DIR, rel), "utf8"))
    .join("\n");
  assert.doesNotMatch(
    tsx,
    /haloColor="var\(--subtle\)"/,
    "AccountsSettingsTab QuotaBar must use --card halo instead of --subtle",
  );
  assert.match(tsx, /haloColor="var\(--card\)"/);
});

test("chat timeline and composer isolate stacking contexts so composer popovers stay above timeline overlays", () => {
  const parseNumericZIndex = (ruleBody: string, label: string): number => {
    const m = ruleBody.match(/\bz-index\s*:\s*(\d+)\b/);
    assert.ok(m, `${label} must declare a numeric z-index`);
    return Number(m[1]);
  };

  const chatPaneCss = stripCssComments(
    fs.readFileSync(path.join(SRC_DIR, "components/chat/ChatPane.css"), "utf8"),
  );
  const readingCss = stripCssComments(
    fs.readFileSync(path.join(SRC_DIR, "components/ReadingHandles.css"), "utf8"),
  );
  const layoutCss = stripCssComments(
    fs.readFileSync(path.join(SRC_DIR, "styles/layout.css"), "utf8"),
  );
  const composerCss = stripCssComments(
    fs.readFileSync(path.join(SRC_DIR, "components/Composer.css"), "utf8"),
  );
  const qdockCss = stripCssComments(
    fs.readFileSync(path.join(SRC_DIR, "components/QueueDockPanel.css"), "utf8"),
  );
  const pluginCss = stripCssComments(
    fs.readFileSync(path.join(SRC_DIR, "ui/PluginViewFrame.css"), "utf8"),
  );

  const timelineRule = chatPaneCss.match(/(?:^|\n)\.timeline-stage\s*\{([\s\S]*?)\}/);
  const composerStageRule = readingCss.match(/(?:^|\n)\.composer-stage\s*\{([\s\S]*?)\}/);
  const topbarRule = layoutCss.match(/(?:^|\n)\.chat-topbar\s*\{([\s\S]*?)\}/);
  assert.ok(timelineRule && composerStageRule && topbarRule);

  const zTimeline = parseNumericZIndex(timelineRule[1], ".timeline-stage");
  const zComposerStage = parseNumericZIndex(composerStageRule[1], ".composer-stage");
  const zTopbar = parseNumericZIndex(topbarRule[1], ".chat-topbar");
  assert.ok(
    zTimeline < zComposerStage && zComposerStage < zTopbar,
    `Expected .timeline-stage (${zTimeline}) < .composer-stage (${zComposerStage}) < .chat-topbar (${zTopbar})`,
  );

  const composerBoxRule = composerCss.match(/(?:^|\n)\.composer-box\s*\{([\s\S]*?)\}/);
  assert.ok(composerBoxRule, "Composer.css must define .composer-box");
  assert.doesNotMatch(
    composerBoxRule[1],
    /\bz-index\s*:/,
    ".composer-box must not trap upward popovers (.mention-pop, .member-pop, .topic-effort-pop, .composer-stop-menu, .plugin-popover) in a low stacking context",
  );

  const qdockRule = qdockCss.match(/(?:^|\n)\.qdock-tray\s*\{([\s\S]*?)\}/);
  assert.ok(qdockRule, "QueueDockPanel.css must define .qdock-tray");
  assert.doesNotMatch(
    qdockRule[1],
    /\bz-index\s*:/,
    ".qdock-tray relies on DOM order before .composer-box so neither creates a stacking-context trap",
  );

  assert.doesNotMatch(
    pluginCss,
    /\.composer-box:has\(\.plugin-popover\)/,
    "PluginViewFrame.css should not need a one-off :has(.plugin-popover) z-index override once .composer-box avoids trapping popovers",
  );
});

test("user message bubble caps width on .msg-user-main rather than using percentage max-width inside a shrink-to-fit flex container", () => {
  const rowCss = stripCssComments(
    fs.readFileSync(path.join(SRC_DIR, "components/ChatTimelineRow.css"), "utf8"),
  );

  const mainRule = rowCss.match(/(?:^|\n)\.msg-user-main\s*\{([\s\S]*?)\}/);
  assert.ok(mainRule, "ChatTimelineRow.css must define .msg-user-main");
  assert.match(
    mainRule[1],
    /\bmax-width\s*:\s*min\(/,
    ".msg-user-main must own the desktop max-width constraint relative to .msg-user-row",
  );

  const bubbleRule = rowCss.match(/(?:^|\n)\.msg-user-main\s*>\s*\.msg-user\s*\{([\s\S]*?)\}/);
  assert.ok(bubbleRule, "ChatTimelineRow.css must define .msg-user-main > .msg-user");
  assert.match(
    bubbleRule[1],
    /\bmax-width\s*:\s*none\b/,
    ".msg-user-main > .msg-user must reset max-width to none so ChatPane.css percentage max-width cannot shrink short bubbles",
  );

  const allBubbleRules = [...rowCss.matchAll(/\.msg-user-main\s*>\s*\.msg-user\s*\{([\s\S]*?)\}/g)];
  for (const [, body] of allBubbleRules) {
    assert.doesNotMatch(
      body,
      /\bmax-width\s*:[^;]*%/,
      ".msg-user-main > .msg-user must never use percentage max-width inside shrink-to-fit .msg-user-main",
    );
  }
});
