import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

function walkFiles(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out.sort();
}

function relSrc(filePath: string): string {
  return path.relative(SRC_DIR, filePath).split(path.sep).join("/");
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

test("SettingsHeader stylesheet preserves 56px min-height, vertical padding, and wrapping", () => {
  const css = stripCssComments(
    fs.readFileSync(path.join(SRC_DIR, "components/SettingsHeader.css"), "utf8"),
  );
  const headMatch = css.match(/\.settings-head\s*\{([\s\S]*?)\}/);
  assert.ok(headMatch, "SettingsHeader.css must define .settings-head");
  assert.match(headMatch[1], /\bmin-height\s*:\s*56px\b/);
  assert.doesNotMatch(headMatch[1], /(?:^|[;\s])height\s*:/);
  assert.match(headMatch[1], /\bpadding\s*:\s*[1-9]\d*px\s+24px\b/);
  assert.match(headMatch[1], /\bflex-wrap\s*:\s*wrap\b/);
});

test("guard: only SettingsHeader.tsx may render .settings-head markup", () => {
  const violations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".ts", ".tsx"])) {
    const rel = relSrc(file);
    if (rel === "components/SettingsHeader.tsx") continue;
    const lines = fs.readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (/\bsettings-head(?:-[a-z0-9-]+)?\b/.test(lines[i])) {
        violations.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Use shared <SettingsHeader /> instead of hand-rolled .settings-head markup:\n${violations.join("\n")}`,
  );
});

test("guard: only SettingsHeader.css may style .settings-head selectors", () => {
  const violations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const rel = relSrc(file);
    if (rel === "components/SettingsHeader.css") continue;
    const clean = stripCssComments(fs.readFileSync(file, "utf8"));
    const withoutDecls = clean.replace(/\{[^{}]*\}/g, "{}");
    for (const m of withoutDecls.matchAll(/\.settings-head(?:-[a-zA-Z0-9_-]+)?\b/g)) {
      violations.push(`${rel}::${m[0]}`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Move all .settings-head styles into components/SettingsHeader.css so individual tabs cannot drift:\n${violations.join("\n")}`,
  );
});

// GeneralSettingsTab renders inside SettingsModal's shared <SettingsHeader /> wrapper.
const TABS_WITHOUT_OWN_HEADER = new Set(["components/GeneralSettingsTab.tsx"]);

test("guard: every standalone *SettingsTab.tsx and SettingsModal.tsx uses <SettingsHeader />", () => {
  const candidates = walkFiles(path.join(SRC_DIR, "components"), [".tsx"]).filter((f) => {
    const rel = relSrc(f);
    return (
      rel === "components/SettingsModal.tsx" ||
      (/^components\/.+SettingsTab\.tsx$/.test(rel) && !TABS_WITHOUT_OWN_HEADER.has(rel))
    );
  });
  assert.ok(candidates.length >= 7, "expected SettingsModal and all standalone *SettingsTab.tsx files");

  const missing: string[] = [];
  for (const file of candidates) {
    const src = fs.readFileSync(file, "utf8");
    if (!/<SettingsHeader\b/.test(src)) {
      missing.push(relSrc(file));
    }
  }
  assert.deepEqual(
    missing,
    [],
    `Settings tabs must render the shared <SettingsHeader />:\n${missing.join("\n")}`,
  );
});

test("guard: settings tab scroll bodies fill the modal width without narrow left-pinned max-width caps", () => {
  const settingsCssFiles = [
    "components/SettingsModal.css",
    "components/GeneralSettingsTab.css",
    "components/AccountsSettingsTab.css",
    "components/CLIToolsSettingsTab.css",
    "components/PluginsSettingsTab.css",
    "components/IngressSettingsTab.css",
    "components/DevicesSettingsTab.css",
    "components/StorageSettingsTab.css",
    "components/FeedbackView.css",
  ];
  const BODY_CHILD_CAP_RE =
    /(?:\.settings-body(?:[a-z0-9_.-]*)|\.ingress-scroll|\.storage-body|\.cli-body|\.plg-body|\.devices-scroll|\.member-detail-scroll)\s*>\s*(?:\*|:not\([^)]*\))\s*\{[^{}]*\bmax-width\s*:\s*\d+(?:\.\d+)?px/g;

  const violations: string[] = [];
  for (const rel of settingsCssFiles) {
    const css = stripCssComments(fs.readFileSync(path.join(SRC_DIR, rel), "utf8"));
    for (const m of css.matchAll(BODY_CHILD_CAP_RE)) {
      violations.push(`${rel}: ${m[0].replace(/\s+/g, " ").trim()}`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Settings scroll bodies must adapt fluidly to .settings-content width instead of hardcoding narrow max-width on children:\n${violations.join("\n")}`,
  );
});
