import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { buildInitialRatchet, scanWorkspace } from "./check.mjs";
import { collectRecentFixChurn, compactReport, evaluateRsiProbe } from "./rsi_probe.mjs";

const row = { runId: 50610216706, goSec: 171, webSec: 0, totalSec: 171, at: "2026-12-20T09:58:49Z" };
const cache = { "354fa070edc45f80ec1326de966d2dee8da156f6": row };

test("priority, remaining hits and UTF-8 budget", () => {
  const input = {
    head: "abc1234", cache, files: new Map([["a.go", { loc: 940 }], ["b.go", { loc: 250 }]]),
    ratchet: { limits: { fileBuffer: 50 }, files: { "a.go": 900 } },
    churn: new Map([["b.go", 3]]),
    result: { violations: [{ rule: "test", target: "x.go", message: "证据🐾".repeat(3000) }], improvements: ["a.go"] },
  };
  const check = (kind, count) => {
    const report = evaluateRsiProbe(input);
    assert.equal(report.candidate.kind, kind);
    assert.equal(report.runnerUpCount, count);
    return report;
  };
  check("collection-integrity", 4);
  input.cache = {};
  const text = compactReport(check("ratchet-violation", 3), 512);
  assert.ok(Buffer.byteLength(text) <= 512);
  assert.ok(JSON.parse(text).candidate.evidence[0].startsWith("证据"));
  input.result.violations = [];
  check("headroom-tight", 2);
  input.maxHeadroom = 9;
  check("rework-hotspot", 1);
  input.churn.clear();
  check("ratchet-tighten", 0);
  input.result.improvements = [];
  assert.equal(evaluateRsiProbe(input), null);
});

test("non-exempt files use the new file limit, excluding CSS and over-limit files", () => {
  for (const limits of [{}, { newFileMaxLoc: 600 }]) {
    const limit = limits.newFileMaxLoc ?? 800;
    const input = { head: "abc1234", ratchet: { files: {}, limits }, churn: new Map(),
      result: { violations: [], improvements: [] }, maxHeadroom: 15,
      files: new Map([["style.css", { loc: limit }], ["over.go", { loc: limit + 1 }], ["safe.go", { loc: limit - 16 }]]) };
    assert.equal(evaluateRsiProbe(input), null);
    input.files.set("edge.go", { loc: limit - 15 });
    assert.equal(evaluateRsiProbe(input).candidate.kind, "headroom-tight");
    input.files.set("full.ts", { loc: limit });
    assert.equal(evaluateRsiProbe(input).candidate.path, "full.ts");
  }
});

test("equal headroom favors more frequent fixes", () => {
  const report = evaluateRsiProbe({
    head: "abc1234", files: new Map([["a.go", { loc: 940 }], ["b.go", { loc: 940 }]]),
    ratchet: { limits: { fileBuffer: 50 }, files: { "a.go": 900, "b.go": 900 } },
    churn: new Map([["a.go", 1], ["b.go", 2]]), result: { violations: [], improvements: [] },
  });
  assert.equal(report.candidate.path, "b.go");
});

function repo(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
    { cwd, windowsHide: true, stdio: "pipe" });
  git("init", "-q");
  const commit = subject => {
    git("add", ".");
    git("commit", "-qm", subject);
  };
  return { cwd, git, commit };
}

test("first-parent fixes follow renames and exclude tests and removed files", t => {
  const { cwd, git, commit } = repo(t);
  for (const name of ["old.go", "old_test.go", "gone.go"]) fs.writeFileSync(path.join(cwd, name), "package example\n");
  commit("fix: initial");
  git("mv", "old.go", "new.go");
  fs.writeFileSync(path.join(cwd, "ordinary.go"), "package example\n");
  commit("refactor: rename");
  fs.appendFileSync(path.join(cwd, "new.go"), "var N = 1\n");
  commit("fix(core): follow up");
  fs.unlinkSync(path.join(cwd, "gone.go"));
  assert.deepEqual([...collectRecentFixChurn(cwd)], [["new.go", 2]]);
});

test("CLI distinguishes skip, errors, match and optional cooldown", t => {
  const { cwd, commit } = repo(t);
  const dir = path.join(cwd, "scripts/health");
  fs.mkdirSync(dir, { recursive: true });
  for (const file of ["check.mjs", "collect.mjs", "review_warn.mjs", "analyzer.mjs", "ts_scan.mjs", "rsi_probe.mjs"]) {
    fs.copyFileSync(new URL(file, import.meta.url), path.join(dir, file));
  }
  commit("initial");
  const run = (status, ...args) => {
    const res = spawnSync(process.execPath, ["scripts/health/check.mjs", "--rsi-probe", ...args],
      { cwd, windowsHide: true, encoding: "utf8" });
    assert.equal(res.status, status, res.stderr);
    if (status !== 0) assert.equal(res.stdout, "");
    if (status === 2) assert.ok(res.stderr);
    return res.stdout;
  };
  run(2, "--ratchet-file", "missing.json");
  run(2, "--max-headroom", "-1");
  run(2, "--ratchet");
  fs.writeFileSync(path.join(dir, "ratchet.json"), JSON.stringify(buildInitialRatchet(scanWorkspace(cwd))));
  run(1);
  const args = ["--ci-cache", "ci.json"];
  const ci = path.join(cwd, "ci.json");
  run(2, ...args);
  for (const bad of [[], "oops", { abc: {} }, { abc: 42 }, { abc: { ...row, runId: 0 } },
    { abc: { ...row, goSec: -1 } }, { abc: { ...row, webSec: "0" } }]) {
    fs.writeFileSync(ci, JSON.stringify(bad));
    run(2, ...args);
  }
  fs.writeFileSync(ci, JSON.stringify({ abc: { ...row, webSec: null } }));
  assert.equal(JSON.parse(run(0, ...args)).candidate.kind, "collection-integrity");
  const broken = path.join(cwd, "broken.json");
  fs.writeFileSync(broken, '{"reported":[]}');
  run(2, ...args, "--state", broken);
  assert.equal(fs.readFileSync(broken, "utf8"), '{"reported":[]}');
  fs.writeFileSync(ci, JSON.stringify(cache));
  const before = fs.readdirSync(cwd);
  const output = run(0, ...args);
  assert.ok(Buffer.byteLength(output) <= 4096);
  assert.equal(JSON.parse(output).candidate.kind, "collection-integrity");
  assert.deepEqual(fs.readdirSync(cwd), before);
  args.push("--state", "cache/state.json");
  assert.equal(run(0, ...args), output);
  run(1, ...args);
  assert.equal(run(0, ...args, "--cooldown-days", "0"), output);
});

test("failed CI runs do not false-trigger collection-integrity and bench-history alerts on worst single-item memory regression", (t) => {
  const failedCache = {
    "deadbeef": { runId: 9001, conclusion: "failure", failedJobs: ["go-test (ubuntu-latest)"], goSec: null, webSec: null, totalSec: null, at: "2026-12-23T01:00:00Z" },
    "cafebabe": { runId: 9002, conclusion: "success", goSec: 120, webSec: 45, totalSec: 165, at: "2026-12-23T02:00:00Z" },
  };
  const noIntegrityReport = evaluateRsiProbe({
    head: "abc1234",
    cache: failedCache,
    files: new Map(),
    ratchet: { limits: { fileBuffer: 50 }, files: {} },
    churn: new Map(),
    result: { violations: [], improvements: [] },
  });
  assert.equal(noIntegrityReport, null, "failed CI run with null timings must not be misreported as collection-integrity");

  // Single-item memory regression in ListTopics300 (+30%) alerts even if geometric mean memIdx < 1.0
  const report = evaluateRsiProbe({
    head: "abc1234",
    cache: failedCache,
    benchHistory: [
      {
        hash: "bbb2222",
        memIdx: 0.88,
        memWorstRatio: 1.3,
        memWorstKey: "ListTopics300",
        memRegressions: [
          { key: "ListTopics300", ratio: 1.3, deltaPct: 30.0, baseBytes: 1000000, curBytes: 1300000, deltaBytes: 300000 },
        ],
      },
    ],
    files: new Map(),
    ratchet: { limits: { fileBuffer: 50 }, files: {} },
    churn: new Map(),
    result: { violations: [], improvements: [] },
  });
  assert.equal(report.candidate.kind, "bench-mem-regression");
  assert.match(report.candidate.reason, /ListTopics300/);
  assert.match(report.candidate.evidence[0], /\+30\.0%/);
});
