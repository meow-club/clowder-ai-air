import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sampler, tree } from "./process_sample.mjs";
import { comparable, delta, goErrors, snapshot, webErrors } from "./contract.mjs";
import { parseBenchText } from "./run.mjs";

test("CIM tree excludes unrelated, exited and reused PID counters", () => {
  const root = { ProcessId: 32048, ParentProcessId: 14760, CreationDate: "/Date(1797865123051)/",
    KernelModeTime: 2031250, UserModeTime: 2500000, WorkingSetSize: 93929472, ThreadCount: 31 };
  const child = { ...root, ProcessId: 3, ParentProcessId: root.ProcessId };
  const initial = tree([root,child,{ ...root, ProcessId: 5 }],root.ProcessId,0);
  assert.equal(initial.threads,62);
  assert.equal(initial.rss,2 * root.WorkingSetSize / 1048576);
  assert.equal(tree([root],root.ProcessId,1000,initial).cpu,0);
  const busy = { ...child, UserModeTime: 22500000 };
  assert.equal(tree([root,busy],root.ProcessId,1000,initial).cpu,200);
  assert.equal(tree([root,{ ...busy, CreationDate: "/Date(1797865123551)/" }],root.ProcessId,1000,initial).cpu,0);
  assert.throws(() => tree([],root.ProcessId,0));
  assert.throws(() => tree([{ ...root, ThreadCount: null }],root.ProcessId,0));
});

test("Go subsets, empty output and missing runs", () => {
  const raw = "BenchmarkListMessagesPageHeavyTools-16 38 8895868 ns/op 11122679 B/op 2444 allocs/op\n";
  assert.ok(goErrors(parseBenchText(""),1).length);
  assert.ok(goErrors(parseBenchText(raw),2).length);
  assert.deepEqual(goErrors(parseBenchText(raw.repeat(2)),2),[]);
});

test("scenario evidence, environment, page errors and direction", () => {
  const input = { switches:5, moved:true, frames:Array(7).fill(4), token:1, markers:true, heap:[1,2,3,4], works:true };
  assert.deepEqual(webErrors(input),[]);
  for (const [key,value] of Object.entries({ switches:4, moved:false, frames:[], token:null, markers:false, heap:[1,2,3], works:false }))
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
