import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const src = new URL("../src/", import.meta.url);
const css = (path: string) => readFileSync(new URL(path.replaceAll("\\", "/"), src), "utf8")
  .replace(/\/\*[^]*?\*\//g, "");
const status = css("styles/staticStatus.css");
const selectors = (list: string) => list.trim().split(/,\s*/);

// Primary working indicator (kneading cat paw) stays animated on Windows desktop;
// all other secondary status animations remain static on Windows, and reduced-motion stops all.
const WINDOWS_EXEMPT = new Set([".working-paw-pad", ".working-paw-toe"]);

for (const scope of ['html[data-desktop-chrome="windows"]', "@media (prefers-reduced-motion: reduce)"]) {
  test(`${scope} stops all infinite status animations, including pseudo-elements`, () => {
    const start = status.indexOf(scope);
    assert.notEqual(start, -1);
    const block = status.slice(start, status.indexOf("\n}", start));
    const stopped = new Set<string>();
    for (const rule of block.matchAll(/([^{}]+)\{[^{}]*animation:\s*none\s*;[^{}]*\}/g)) {
      for (const selector of selectors(rule[1])) stopped.add(selector);
    }
    const isWindowsScope = scope.includes("windows");
    for (const file of readdirSync(src, { recursive: true })) {
      if (!file.endsWith(".css")) continue;
      for (const rule of css(file).matchAll(/([^{}]+)\{[^{}]*animation(?:-iteration-count)?:[^;{}]*\binfinite\b[^{}]*\}/g)) {
        for (const selector of selectors(rule[1])) {
          if (isWindowsScope && WINDOWS_EXEMPT.has(selector)) continue;
          assert.ok(stopped.has(selector), `${file}: ${selector}`);
        }
      }
    }
  });
}

test("desktop busy states use shared motion components", () => {
  const frozen = /(?:^|["'\x60\s])(?:spin|is-spinning|cli-spin|comp-spin|dt-update-spin|update-spin|usage-spin|msg-wait-dots|working-routing-dots|is-indeterminate)(?=["'\x60\s]|$)|<Loader(?:2|Circle)\b/;
  for (const file of readdirSync(src, { recursive: true })) {
    if (!file.endsWith(".tsx")) continue;
    const path = file.replaceAll("\\", "/");
    if (/^components\/(MobileComposer|MobileRelayApp|WorkingIndicator)\.tsx$/.test(path)) continue;
    const match = readFileSync(new URL(path, src), "utf8").match(frozen);
    assert.ok(!match, path + ": " + match?.[0]);
  }
});
