import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";

// One request per line. Never request command lines or other process metadata.
const script = String.raw`
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
while ($null -ne [Console]::ReadLine()) {
  try {
    $fields = 'ProcessId','ParentProcessId','CreationDate','KernelModeTime','UserModeTime','WorkingSetSize','ThreadCount'
    $rows = Get-CimInstance Win32_Process -Property $fields | Select-Object -Property $fields
    [Console]::WriteLine((ConvertTo-Json -InputObject $rows -Compress))
  } catch { [Console]::WriteLine((ConvertTo-Json $_.Exception.Message -Compress)) }
}
`;

function unixRows() {
  const ps = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,time=,lstart=," +
    (process.platform === "darwin" ? "thcount=" : "nlwp=")], { encoding: "utf8" });
  return ps.trim().split("\n").map(line => {
    const [pid, parent, rss, time, ...rest] = line.trim().split(/\s+/);
    const [seconds, minutes, hours, days] = time.split(/[:-]/).reverse().map(Number);
    return { ProcessId: +pid, ParentProcessId: +parent, WorkingSetSize: rss * 1024,
      ThreadCount: +rest.pop(), CreationDate: rest.join(" "), KernelModeTime: 0,
      UserModeTime: (seconds + minutes * 60 + (hours || 0) * 3600 + (days || 0) * 86400) * 1e7 };
  });
}

export function tree(rows, pid, now, prev, wallTime = performance.timeOrigin + now) {
  if (!Array.isArray(rows)) throw Error(String(rows));
  const born = date => Number(date?.match(/^\/Date\((\d+)\)/)?.[1]) || Date.parse(date);
  const children = new Map();
  for (const row of rows) {
    if (!children.has(row.ParentProcessId)) children.set(row.ParentProcessId, []);
    children.get(row.ParentProcessId).push(row);
  }
  const root = rows.find(r => r.ProcessId === pid);
  if (!root || (prev && prev.birth !== root.CreationDate)) throw Error("root exited or replaced");
  const ticks = new Map();
  let rss = 0, threads = 0, delta = 0;
  const queue = [root];
  for (const r of queue) {
    const key = r.ProcessId + ":" + r.CreationDate;
    if (ticks.has(key)) continue;
    if (!r.CreationDate || ![r.WorkingSetSize, r.ThreadCount, r.KernelModeTime, r.UserModeTime].every(Number.isFinite))
      throw Error("missing process counters");
    const total = r.KernelModeTime + r.UserModeTime;
    ticks.set(key, total);
    if (prev?.ticks.has(key)) delta += Math.max(0, total - prev.ticks.get(key));
    else if (prev) {
      const created = born(r.CreationDate);
      if (created >= prev.wallTime && created <= wallTime) delta += total;
    }
    rss += r.WorkingSetSize;
    threads += r.ThreadCount;
    for (const child of children.get(r.ProcessId) || []) {
      if (!(born(child.CreationDate) < born(r.CreationDate))) queue.push(child);
    }
  }
  // Working sets include shared pages once per process.
  // Departed processes have no final counters. Their last interval is unobservable.
  const exited = prev ? [...prev.ticks.keys()].filter(k => !ticks.has(k)).length : 0;
  return { now, wallTime, exited, birth: root.CreationDate, ticks, rss: rss / 1048576, threads,
    cpu: prev ? delta / 100 / (now - prev.now) : null };
}

export function sampler() {
  let worker, lines;
  const reasons = [], limitations = new Set();
  async function sample(pid, prev) {
    const start = performance.now();
    try {
      let rows;
      if (process.platform === "win32") {
        if (!worker) {
          worker = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
            { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
          lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
          worker.on("error", e => reasons.push(e.message));
          worker.stdin.on("error", e => reasons.push(e.message));
        }
        const timer = setTimeout(() => worker.kill(), 15000);
        try {
          worker.stdin.write("sample\n");
          const { value } = await lines.next();
          if (!value) throw Error("CIM worker unavailable");
          rows = JSON.parse(value);
        } finally { clearTimeout(timer); }
      } else rows = unixRows();
      const result = tree(rows, pid, performance.now(), prev);
      if (result.exited) limitations.add('CPU lower bound: exited processes have no final counters');
      // CIM enumerates asynchronously. A child can start after its parent was
      // read but before the previous response reaches Node.
      return { ...result, wallTime: performance.timeOrigin + start, costMs: result.now - start };
    } catch (e) {
      reasons.push(e.message);
      return null;
    }
  }
  return { sample, reasons, limitations, close() { worker?.stdin.end(); } };
}
