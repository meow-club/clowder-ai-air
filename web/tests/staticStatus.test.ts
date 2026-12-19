import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const src = new URL("../src/", import.meta.url);
const css = (path: string) => readFileSync(new URL(path.replaceAll("\\", "/"), src), "utf8")
  .replace(/\/\*[^]*?\*\//g, "");
const status = css("styles/staticStatus.css");
const selectors = (list: string) => list.trim().split(/,\s*/);

for (const scope of ['html[data-desktop-chrome="windows"]', "@media (prefers-reduced-motion: reduce)"]) {
  test(`${scope} stops all infinite status animations, including pseudo-elements`, () => {
    const start = status.indexOf(scope);
    assert.notEqual(start, -1);
    const block = status.slice(start, status.indexOf("\n}", start));
    const stopped = new Set<string>();
    for (const rule of block.matchAll(/([^{}]+)\{[^{}]*animation:\s*none\s*;[^{}]*\}/g)) {
      for (const selector of selectors(rule[1])) stopped.add(selector);
    }
    for (const file of readdirSync(src, { recursive: true })) {
      if (!file.endsWith(".css")) continue;
      for (const rule of css(file).matchAll(/([^{}]+)\{[^{}]*animation(?:-iteration-count)?:[^;{}]*\binfinite\b[^{}]*\}/g)) {
        for (const selector of selectors(rule[1])) {
          assert.ok(stopped.has(selector), `${file}: ${selector}`);
        }
      }
    }
  });
}
