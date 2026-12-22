import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sampler, tree } from "./process_sample.mjs";
import { checkCoverage, comparable, delta, goErrors, snapshot, webErrors } from "./contract.mjs";
import { buildChromeLaunchArgs } from "./web_perf.mjs";
import { shouldRunWebBench } from "./record.mjs";
import { parseBenchText } from "./run.mjs";

test("only Linux CI uses container Chrome flags", () => {
  for (const [platform, CI] of [["linux", "true"], ["linux", ""], ["win32", "true"], ["darwin", ""]]) {
    const args = buildChromeLaunchArgs("profile", { platform, env: { CI } });
    for (const flag of ["--no-sandbox", "--disable-dev-shm-usage"]) {
      assert.equal(args.includes(flag), platform === "linux" && !!CI);
    }
  }
});

test("Web gate uses the latest nonempty sample, changes and commit spacing", () => {
  const history = { records: [{ web: { idleCpuPct: 0 } }, { web: {} }] };
  assert.equal(shouldRunWebBench({ records: [{ web: {} }] }, {}), true);
  assert.equal(shouldRunWebBench(history, { force: true }), true);
  for (const [webChangedSinceLast, commitsSinceLast, expected] of [[true, 4, false], [true, 5, true], [false, 9, false]]) {
    assert.equal(shouldRunWebBench(history, { webChangedSinceLast, commitsSinceLast }), expected);
  }
});

test("failed Chrome can preserve Go results but cannot create an empty snapshot", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-soft-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const history = path.join(dir, "history.json"), file = path.join(dir, "go.txt");
  fs.writeFileSync(file, "BenchmarkListMessagesPageHeavyTools-16 38 8895868 ns/op 11122679 B/op 2444 allocs/op\n");
  // Node rejects Chrome flags even when a real web/dist is present.
  const record = (...args) => spawnSync(process.execPath, [
    "scripts/bench/record.mjs", "--history", history, "--run-web", ...args,
  ], { windowsHide: true, encoding: "utf8", env: { ...process.env, CLOWDER_BENCH_CHROME: process.execPath } });
  assert.equal(record("--web-soft-fail").status, 1);
  assert.equal(record("--go-file", file).status, 1);
  assert.equal(fs.existsSync(history), false);
  const result = record("--go-file", file, "--web-soft-fail");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /warning/i);
  const [entry] = JSON.parse(fs.readFileSync(history)).records;
  assert.equal(entry.go.ListMessagesPageHeavyTools.ns, 8895868);
  assert.deepEqual(entry.web, {});
  const records = [entry, { web: {} }];
  for (const commitsSinceLast of [0, 1, 2, 3, 4, 5]) {
    assert.equal(shouldRunWebBench({ records }, { commitsSinceLast }), commitsSinceLast === 5);
  }
  assert.equal(shouldRunWebBench({ records }, { force: true, commitsSinceLast: 1 }), true);
  const gate = (...args) => record("--should-run-web", ...args);
  assert.equal(gate().stdout.trim(), "false");
  fs.writeFileSync(history, JSON.stringify({ records: [{ hash: "missing-ref", web: { idleCpuPct: 0 } }] }));
  const missing = gate();
  assert.equal(missing.status, 0);
  assert.equal(missing.stdout.trim(), "false");
  assert.equal(gate("--force").stdout.trim(), "true");
});

test("CIM tree excludes unrelated, exited and reused PID counters", () => {
  const root = { ProcessId: 32048, ParentProcessId: 14760, CreationDate: "/Date(1797865123051)/",
    KernelModeTime: 2031250, UserModeTime: 2500000, WorkingSetSize: 93929472, ThreadCount: 31 };
  const child = { ...root, ProcessId: 3, ParentProcessId: root.ProcessId };
  const initial = tree([root,child,{ ...root, ProcessId: 5 }],root.ProcessId,0,undefined,1797865123051);
  assert.equal(initial.threads,62);
  assert.equal(initial.rss,2 * root.WorkingSetSize / 1048576);
  assert.equal(tree([root,child],root.ProcessId,1000,initial,1797865124051).cpu,0);
  assert.equal(tree([root],root.ProcessId,1000,initial,1797865124051).exited,1);
  const busy = { ...child, UserModeTime: 22500000 };
  assert.equal(tree([root,busy],root.ProcessId,1000,initial,1797865124051).cpu,200);
  const newborn = { ...child, CreationDate: "/Date(1797865123551)/", KernelModeTime: 0, UserModeTime: 5000000 };
  assert.equal(tree([root,newborn],root.ProcessId,1000,initial,1797865124051).cpu,50);
  assert.equal(tree([root,child,{ ...newborn, ProcessId: 6 }],root.ProcessId,1000,initial,1797865124051).cpu,50);
  assert.throws(() => tree([],root.ProcessId,0));
  assert.throws(() => tree([{ ...root, ThreadCount: null }],root.ProcessId,0));
});

test("partial process windows cannot prove peaks or steady state", () => {
  checkCoverage([null,null]);
  checkCoverage([{},{}]);
  for (const window of [[{},null,{}],[null,{}],[{},null]]) assert.throws(() => checkCoverage(window));
});

test("failed Go launch replaces prior valid output and sidecar", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "go-launch-"));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const file = path.join(dir, "last.txt");
  fs.writeFileSync(file, "BenchmarkListMessagesPageHeavyTools-16 38 8895868 ns/op 11122679 B/op 2444 allocs/op\n");
  fs.writeFileSync(file+".meta.json", JSON.stringify(snapshot({}, {})));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PATH"));
  const result = spawnSync(process.execPath, ["scripts/bench/run.mjs", "--save", file],
    { windowsHide:true, env:{ ...env, PATH:dir } });
  assert.equal(result.status,1);
  assert.equal(fs.readFileSync(file,"utf8"),"");
  assert.equal(JSON.parse(fs.readFileSync(file+".meta.json")).status,"invalid");
});

test("Go subsets, empty output and missing runs", () => {
  const raw = "BenchmarkListMessagesPageHeavyTools-16 38 8895868 ns/op 11122679 B/op 2444 allocs/op\n";
  assert.ok(goErrors(parseBenchText(""),1).length);
  assert.ok(goErrors(parseBenchText(raw),2).length);
  assert.deepEqual(goErrors(parseBenchText(raw.repeat(2)),2),[]);
});

test("scenario evidence, environment, page errors and direction", () => {
  const input = { switches:5, moved:true, frames:Array(7).fill(4), token:1, markers:true, heap:[1,2,3], streamHeap:[1,2,3,4], works:true };
  assert.deepEqual(webErrors(input),[]);
  for (const [key,value] of Object.entries({ switches:4, moved:false, frames:[], token:null, markers:false, heap:[1,null,3], streamHeap:[1], works:false }))
    assert.ok(webErrors({ ...input, [key]:value }).length);
  const a = snapshot({}, {}, [], ["CIM"]);
  assert.equal(a.status,"incomplete");
  const b = snapshot({}, {}, [], ["CIM"], null, ["exception"]);
  assert.equal(b.status,"invalid");
  assert.throws(() => comparable(a,b));
  const c = structuredClone(a);
  c.meta.env.commit = "other";
  comparable(a,c);
  c.meta.env.cpu = "other";
  assert.throws(() => comparable(a,c));
  assert.match(delta(0,3),/\+3 REGRESSION/);
  assert.match(delta(60,55,"higher"),/REGRESSION/);
  assert.match(delta(null,0),/N\/A/);
});

test("archive rejects invalid sidecars and Web errors, preserves legacy and real zero", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"bench-test-"));
  t.after(() => fs.rmSync(dir,{ recursive:true,force:true }));
  const history = path.join(dir,"history.json"), file = path.join(dir,"input");
  const record = flag => spawnSync(process.execPath,["scripts/bench/record.mjs","--history",history,flag,file],
    { windowsHide:true,encoding:"utf8" });
  fs.writeFileSync(file,"BenchmarkListMessagesPageHeavyTools-16 38 8895868 ns/op 11122679 B/op 2444 allocs/op\n");
  assert.equal(record("--go-file").status,0);
  fs.writeFileSync(file+".meta.json",JSON.stringify(snapshot({}, {}, ["invalid"])));
  assert.equal(record("--go-file").status,1);
  fs.writeFileSync(file,JSON.stringify({meta:{pageErrors:["exception"]},metrics:{idleCpuPct:1}}));
  assert.equal(record("--web-file").status,1);
  fs.writeFileSync(file,JSON.stringify(snapshot({idleCpuPct:0,idleThreads:null},{},[],["missing"])));
  assert.equal(record("--web-file").status,0);
  assert.deepEqual(JSON.parse(fs.readFileSync(history)).records[0].web,{idleCpuPct:0});
});

test("Windows tree responds to busy child and disappears on exit", { skip:process.platform !== "win32" }, async () => {
  const meter = sampler();
  const child = spawn(process.execPath,["-e", `
    const worker = require("node:child_process").spawn(process.execPath, ["-e",
      "process.stdin.once('data',()=>{const end=Date.now()+3000;while(Date.now()<end){} });process.stdin.resume()"],
      {windowsHide:true});
    process.stdout.write(String(worker.pid));
    process.stdin.pipe(worker.stdin);
  `], {windowsHide:true});
  try {
    const [pid] = await once(child.stdout,"data");
    const first = await meter.sample(child.pid);
    await sleep(500);
    const idle = await meter.sample(child.pid,first);
    assert.ok(idle.rss > 0 && idle.threads > 0 && idle.ticks.size >= 2);
    child.stdin.write("busy");
    await sleep(750);
    const busy = await meter.sample(child.pid,idle);
    assert.ok(busy.cpu > idle.cpu);
    child.stdin.end();
    await once(child,"exit");
    assert.equal(await meter.sample(Number(pid)),null);
    assert.ok(meter.reasons.length);
  } finally {
    child.stdin.end();
    meter.close();
  }
});
