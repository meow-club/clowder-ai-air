import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const webRoot = resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(resolve(webRoot, rel), "utf8");

test("LegacyMigration uses zero-collapse flat layout with auto-fill and clear control", () => {
  const tsx = read("src/ui/LegacyMigration.tsx");
  const css = read("src/ui/LegacyMigration.css");
  const systemSection = read("src/components/general/SystemSection.tsx");
  const systemTypes = read("src/lib/api/systemTypes.ts");

  // Zero-collapse: no <details>/<summary> inside LegacyMigration and no outer toggle in SystemSection.
  assert.doesNotMatch(tsx, /<details\b|<summary\b/i, "LegacyMigration must not use <details>/<summary>");
  assert.doesNotMatch(systemSection, /legacyMigrationOpen|general-migration-toggle/, "SystemSection must not wrap LegacyMigration in an outer collapse toggle");
  assert.match(systemSection, /<LegacyMigration\s+variant="settings"/, "SystemSection should mount LegacyMigration directly as a flat section");

  // Lightweight 6+4 count contract on LegacySource.
  for (const field of ["skillsOptional?", "skillsSkipped?", "mcpsOptional?", "mcpsSkipped?"]) {
    assert.ok(systemTypes.includes(field), `LegacySource.counts missing ${field}`);
  }

  // Auto-fill, appliedPath dirty tracking, clear button, candidate sync, error single-rescan.
  assert.match(tsx, /appliedPath/, "LegacyMigration must track appliedPath separately from draft input");
  assert.match(tsx, /function selectCandidate\(/, "Candidate switch must sync path and appliedPath");
  assert.match(tsx, /function clearPath\(/, "Inline clear control must clear path and refocus input");
  assert.match(tsx, /legacy-path-clear/, "Path field must render inline clear button");
  assert.match(tsx, /setResult\(undefined\)/, "Starting or failing a scan must clear stale previous results");

  // Zero-recommended, empty copy, subpath-only-when-different, hideWhenNoReadyAgents.
  assert.match(tsx, /查看可选项/, "Zero-recommended state must switch CTA to 查看可选项");
  assert.match(tsx, /未发现用户成员/, "Zero-cat state must explicitly state 未发现用户成员");
  assert.match(tsx, /未发现旧版数据/, "Empty state must use lightweight 未发现旧版数据 copy");
  assert.match(tsx, /source\.activeDir !== source\.rootDir/, "Subpath line must only render when activeDir differs from rootDir");
  assert.match(tsx, /if \(hideWhenNoReadyAgents && state\.readyAgents\.length === 0\) return null/, "Banner must preserve hideWhenNoReadyAgents");

  // CSS responsive & alignment checks.
  assert.match(css, /\.general-inset-row\.legacy-result-row[\s\S]*align-items:\s*flex-start;/, "Result row must top-align right controls");
  assert.match(css, /@media \(max-width: 600px\)[\s\S]*flex:\s*none;/, "Narrow viewport must reset flex basis on result main");
});
