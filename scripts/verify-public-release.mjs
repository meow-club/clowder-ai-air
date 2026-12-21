#!/usr/bin/env node
/**
 * Anonymous post-release verification for Clowder AI public GitHub Releases (zero third-party deps).
 * Usage: node scripts/verify-public-release.mjs [--tag vX.Y.Z]   (omit --tag to verify latest)
 * Clears CLOWDER_* / GH_TOKEN / GITHUB_TOKEN, isolates HOME/APPDATA/TEMP/XDG_* into one temp root,
 * downloads over HTTPS without credentials, installs/extracts inside the temp root, runs a real
 * loopback smoke (health, HTML/assets, write/read, graceful stop, restart persistence), then cleans up.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
export const REPO = "meow-club/clowder-ai-air";
const USER_AGENT = "clowder-public-release-verify";
const TAG_RE = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const BLOCKED_ENV = new Set(["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]);
const WIN_HELPER_CS = String.raw`
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
public static class WinHelper {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
        public int cb; public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    delegate bool HandlerRoutine(uint ctrlType);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleCtrlHandler(HandlerRoutine handler, bool add);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GenerateConsoleCtrlEvent(uint ctrlEvent, uint processGroupId);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetConsoleProcessList(uint[] list, uint count);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetLastError();
    static string Quote(string a) {
        if (a.Length > 0 && a.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return a;
        var sb = new StringBuilder("\""); int bs = 0;
        foreach (char c in a) {
            if (c == '\\') { bs++; continue; }
            if (c == '"') { sb.Append('\\', bs * 2 + 1).Append('"'); bs = 0; continue; }
            if (bs > 0) { sb.Append('\\', bs); bs = 0; }
            sb.Append(c);
        }
        return sb.Append('\\', bs * 2).Append('"').ToString();
    }
    public static int Main(string[] args) {
        if (args.Length >= 1 && args[0] == "host") return Host(args);
        if (args.Length >= 3 && args[0] == "ctrlbreak") return CtrlBreak(uint.Parse(args[1]), args[2]);
        return 2;
    }
    static int Host(string[] args) {
        if (args.Length < 4) return 2;
        string state = args[1], cwd = args[2], exe = args[3];
        var cmd = new StringBuilder(Quote(exe));
        for (int i = 4; i < args.Length; i++) cmd.Append(' ').Append(Quote(args[i]));
        var si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        si.dwFlags = 1; si.wShowWindow = 0; // STARTF_USESHOWWINDOW + SW_HIDE
        PROCESS_INFORMATION pi;
        // CREATE_NEW_CONSOLE | CREATE_NEW_PROCESS_GROUP: hidden dedicated console, never the host console.
        if (!CreateProcessW(exe, cmd, IntPtr.Zero, IntPtr.Zero, false, 0x10 | 0x200, IntPtr.Zero, cwd, ref si, out pi)) {
            File.WriteAllText(state, "error=" + GetLastError()); return 3;
        }
        File.WriteAllText(state, "pid=" + pi.dwProcessId + ";code=running");
        uint wait = WaitForSingleObject(pi.hProcess, 120000), code = 0;
        bool exited = wait == 0 && GetExitCodeProcess(pi.hProcess, out code);
        if (!exited) { TerminateProcess(pi.hProcess, 137); code = 137; }
        CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
        File.WriteAllText(state, "pid=" + pi.dwProcessId + ";code=" + code + ";exited=" + (exited ? "1" : "0"));
        return 0;
    }
    static int CtrlBreak(uint targetPid, string outPath) {
        var sb = new StringBuilder();
        FreeConsole();
        bool attached = AttachConsole(targetPid);
        sb.Append("attached=").Append(attached ? "1" : "0").Append(";err=").Append(GetLastError()).Append(";");
        if (!attached) { File.WriteAllText(outPath, sb.ToString()); return 3; }
        HandlerRoutine handler = delegate(uint t) { return true; };
        bool set = SetConsoleCtrlHandler(handler, true);
        GC.KeepAlive(handler);
        uint[] pids = new uint[64];
        uint n = GetConsoleProcessList(pids, (uint)pids.Length);
        uint self = (uint)Process.GetCurrentProcess().Id;
        bool targetPresent = false, safe = n >= 1 && n <= 2;
        sb.Append("handler=").Append(set ? "1" : "0").Append(";pids=");
        for (uint i = 0; i < n && i < pids.Length; i++) {
            sb.Append(pids[i]).Append(",");
            if (pids[i] == targetPid) targetPresent = true;
            if (pids[i] != targetPid && pids[i] != self) safe = false;
        }
        sb.Append(";self=").Append(self).Append(";");
        if (!targetPresent || !safe) { File.WriteAllText(outPath, sb.Append("refused=1;").ToString()); return 4; }
        bool sent = GenerateConsoleCtrlEvent(1, targetPid); // CTRL_BREAK_EVENT -> Go os.Interrupt
        sb.Append("sent=").Append(sent ? "1" : "0").Append(";err=").Append(GetLastError()).Append(";");
        File.WriteAllText(outPath, sb.ToString());
        return sent ? 0 : 5;
    }
}
`;
export function validateTag(raw) {
  const tag = String(raw || "").trim();
  if (!TAG_RE.test(tag)) throw new Error(`Invalid release tag "${raw}" (expected vX.Y.Z or vX.Y.Z-beta.N)`);
  return tag;
}
export function parseTagFromReleaseLocation(location) {
  if (!location) return "";
  try {
    const u = new URL(String(location), `https://github.com/${REPO}/releases`);
    if (u.hostname !== "github.com") return "";
    const m = u.pathname.match(/^\/meow-club\/clowder-ai-air\/releases\/tag\/([^/]+)\/?$/);
    return m ? decodeURIComponent(m[1]) : "";
  } catch {
    return "";
  }
}
function rawRequest(url, { method = "GET", headers = {}, body = null, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (err) { reject(err); return; }
    const mod = u.protocol === "https:" ? https : u.protocol === "http:" ? http : null;
    if (!mod) { reject(new Error(`Unsupported URL protocol: ${url}`)); return; }
    const req = mod.request(u, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`Request timeout (${timeoutMs}ms): ${url}`)));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}
export async function resolveLatestTag({ request = rawRequest } = {}) {
  try {
    const res = await request(`https://github.com/${REPO}/releases/latest`, {
      headers: { "User-Agent": USER_AGENT, Accept: "text/html" },
      timeoutMs: 20000,
    });
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      const tag = parseTagFromReleaseLocation(res.headers.location);
      if (tag) return validateTag(tag);
    }
  } catch {
    // fall through to the anonymous GitHub API fallback
  }
  const res = await request(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/vnd.github+json" },
    timeoutMs: 20000,
  });
  if (res.status !== 200) throw new Error(`Failed to resolve latest release tag (anonymous API HTTP ${res.status})`);
  let json;
  try { json = JSON.parse(res.body.toString("utf8")); } catch { throw new Error("Invalid JSON from anonymous latest-release API"); }
  return validateTag(json.tag_name);
}
export function parseChecksumIndex(text) {
  const index = new Map();
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^([0-9a-fA-F]{64})[ \t]+\*?([^\s/\\]+)$/);
    if (!m) throw new Error(`Invalid checksum line: ${line}`);
    const hash = m[1].toLowerCase();
    const name = m[2];
    if (name === "." || name === "..") throw new Error(`Invalid checksum filename: ${name}`);
    if (index.has(name)) throw new Error(`Duplicate checksum entry: ${name}`);
    index.set(name, hash);
  }
  if (index.size === 0) throw new Error("Checksum file is empty");
  return index;
}
export function requireChecksum(index, filename) {
  if (!filename || /[\\/]/.test(filename) || filename === "." || filename === "..") {
    throw new Error(`Invalid asset filename: ${filename}`);
  }
  if (!index.has(filename)) throw new Error(`Checksum entry missing for ${filename}`);
  return index.get(filename);
}
export function verifyChecksum(actual, expected, label) {
  const a = String(actual || "").trim().toLowerCase();
  const e = String(expected || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(a)) throw new Error(`Invalid actual SHA256 for ${label}: ${actual}`);
  if (!/^[0-9a-f]{64}$/.test(e)) throw new Error(`Invalid expected SHA256 for ${label}: ${expected}`);
  if (a !== e) throw new Error(`Checksum mismatch for ${label}: expected ${e}, got ${a}`);
  return a;
}
export function verifyVersionOutput(output, expectedTag) {
  const tag = validateTag(expectedTag);
  const line = String(output || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean) || "";
  const fields = line.split(/\s+/);
  if (fields.length < 2 || fields[0] !== "clowder") throw new Error(`Unexpected version output: ${JSON.stringify(line)}`);
  if (fields[1] !== tag) throw new Error(`Version mismatch: expected ${tag}, got ${fields[1]}`);
  return fields[1];
}
export function extractAssetRefs(html) {
  const refs = [];
  const re = /(?:src|href)\s*=\s*["'](\/assets\/[^"'<>]+\.(?:js|css))["']/g;
  let m;
  while ((m = re.exec(String(html || "")))) {
    const ref = m[1];
    if (ref.includes("..") || !/^\/assets\/[A-Za-z0-9._/-]+\.(?:js|css)$/.test(ref)) {
      throw new Error(`Invalid asset reference in index.html: ${ref}`);
    }
    if (!refs.includes(ref)) refs.push(ref);
  }
  if (!refs.some((r) => r.endsWith(".js"))) throw new Error("index.html is missing bundled /assets/*.js reference");
  if (!refs.some((r) => r.endsWith(".css"))) throw new Error("index.html is missing bundled /assets/*.css reference");
  return refs;
}
export function verifyAssetResponse(ref, status, contentType, body) {
  if (status !== 200) throw new Error(`Static asset ${ref} returned HTTP ${status}`);
  const ct = String(contentType || "").trim();
  if (!ct) throw new Error(`Static asset ${ref} missing Content-Type`);
  if (/text\/html/i.test(ct)) throw new Error(`Static asset ${ref} returned HTML Content-Type: ${ct}`);
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ""), "utf8");
  if (buf.length === 0) throw new Error(`Static asset ${ref} returned empty body`);
  const head = buf.subarray(0, 256).toString("utf8").trimStart().toLowerCase();
  if (head.startsWith("<!doctype html") || head.startsWith("<html")) throw new Error(`Static asset ${ref} returned HTML body`);
  return { ref, contentType: ct, bytes: buf.length };
}
export function verifyHealthResponse(expectedTag, status, body) {
  if (status !== 200) throw new Error(`/api/v1/health returned HTTP ${status}`);
  let json;
  try { json = JSON.parse(Buffer.isBuffer(body) ? body.toString("utf8") : String(body || "")); } catch {
    throw new Error("Invalid JSON from /api/v1/health");
  }
  if (json.status !== "ok") throw new Error(`/api/v1/health status is ${JSON.stringify(json.status)}`);
  if (json.version && json.version !== expectedTag) {
    throw new Error(`/api/v1/health version mismatch: expected ${expectedTag}, got ${json.version}`);
  }
  return json;
}
export function verifyProjectPresence(payload, expected) {
  let data = payload;
  if (typeof payload === "string" || Buffer.isBuffer(payload)) {
    try { data = JSON.parse(Buffer.isBuffer(payload) ? payload.toString("utf8") : payload); } catch {
      throw new Error("Invalid JSON from /api/v1/projects");
    }
  }
  const projects = Array.isArray(data) ? data : data && data.projects;
  if (!Array.isArray(projects)) throw new Error("Unexpected /api/v1/projects payload: missing projects array");
  const found = projects.find((p) => p && p.id === expected.id);
  if (!found) throw new Error(`Persisted project ${expected.id} missing from /api/v1/projects`);
  if (found.name !== expected.name) {
    throw new Error(`Persisted project ${expected.id} name mismatch: expected ${expected.name}, got ${found.name}`);
  }
  if (path.resolve(String(found.path || "")) !== path.resolve(String(expected.path || ""))) {
    throw new Error(`Persisted project ${expected.id} path mismatch: expected ${path.resolve(expected.path)}, got ${found.path}`);
  }
  return found;
}
export async function verifyServerSurface(baseUrl, expectedTag, { request = rawRequest } = {}) {
  const base = String(baseUrl).replace(/\/+$/, "");
  const healthRes = await request(`${base}/api/v1/health`, { headers: { Accept: "application/json" }, timeoutMs: 15000 });
  const health = verifyHealthResponse(expectedTag, healthRes.status, healthRes.body);
  const rootRes = await request(`${base}/`, { headers: { Accept: "text/html" }, timeoutMs: 15000 });
  if (rootRes.status !== 200) throw new Error(`GET / returned HTTP ${rootRes.status}`);
  const rootContentType = String(rootRes.headers["content-type"] || "");
  if (!/text\/html/i.test(rootContentType)) throw new Error(`GET / did not return text/html (got ${rootContentType || "<empty>"})`);
  const refs = extractAssetRefs(rootRes.body.toString("utf8"));
  const assets = [];
  for (const ref of refs) {
    const res = await request(`${base}${ref}`, { headers: { Accept: "*/*" }, timeoutMs: 15000 });
    assets.push(verifyAssetResponse(ref, res.status, res.headers["content-type"], res.body));
  }
  return { health, rootStatus: rootRes.status, rootContentType, assets };
}
export async function verifyProjectWriteRead(baseUrl, project, { request = rawRequest } = {}) {
  const base = String(baseUrl).replace(/\/+$/, "");
  const res = await request(`${base}/api/v1/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: Buffer.from(JSON.stringify(project)),
    timeoutMs: 15000,
  });
  if (res.status !== 201) throw new Error(`POST /api/v1/projects returned HTTP ${res.status}: ${res.body.toString("utf8").slice(0, 300)}`);
  let created;
  try { created = JSON.parse(res.body.toString("utf8")); } catch { throw new Error("Invalid JSON from POST /api/v1/projects"); }
  if (!created || !created.id) throw new Error("Created project is missing id");
  const expected = { id: created.id, name: project.name, path: project.path };
  if (created.name !== project.name) throw new Error(`Created project name mismatch: expected ${project.name}, got ${created.name}`);
  verifyProjectPresence({ projects: [created] }, expected);
  const listRes = await request(`${base}/api/v1/projects`, { headers: { Accept: "application/json" }, timeoutMs: 15000 });
  if (listRes.status !== 200) throw new Error(`GET /api/v1/projects returned HTTP ${listRes.status}`);
  verifyProjectPresence(listRes.body, expected);
  return expected;
}
export async function verifyProjectPersisted(baseUrl, expected, { request = rawRequest } = {}) {
  const base = String(baseUrl).replace(/\/+$/, "");
  const res = await request(`${base}/api/v1/projects`, { headers: { Accept: "application/json" }, timeoutMs: 15000 });
  if (res.status !== 200) throw new Error(`GET /api/v1/projects returned HTTP ${res.status}`);
  return verifyProjectPresence(res.body, expected);
}
export function buildIsolatedEnv(tempRoot, baseEnv = process.env) {
  const root = path.resolve(tempRoot);
  const dirs = {
    HOME: path.join(root, "home"),
    USERPROFILE: path.join(root, "home"),
    APPDATA: path.join(root, "appdata"),
    LOCALAPPDATA: path.join(root, "localappdata"),
    XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    XDG_CACHE_HOME: path.join(root, "xdg-cache"),
    XDG_DATA_HOME: path.join(root, "xdg-data"),
    XDG_STATE_HOME: path.join(root, "xdg-state"),
    TMPDIR: path.join(root, "tmp"),
    TEMP: path.join(root, "tmp"),
    TMP: path.join(root, "tmp"),
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper.startsWith("CLOWDER_") || BLOCKED_ENV.has(upper)) continue;
    env[key] = value;
  }
  return Object.assign(env, dirs);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function removeTempRoot(root) {
  for (let i = 0; i < 20; i++) {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
    if (!fs.existsSync(root)) return true;
    await sleep(150);
  }
  throw new Error(`Failed to remove temp directory: ${root}`);
}
export async function withTempRoot(fn, onCleanup) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-public-verify-"));
  try {
    return await fn(root);
  } finally {
    await removeTempRoot(root);
    if (typeof onCleanup === "function") onCleanup(root);
  }
}
let logSeq = 0;
export function runProcess(cmd, args, { cwd, env, logDir, timeoutMs = 60000 } = {}) {
  fs.mkdirSync(logDir, { recursive: true });
  const id = `${process.pid}-${++logSeq}`;
  const outPath = path.join(logDir, `proc-${id}.out.log`);
  const errPath = path.join(logDir, `proc-${id}.err.log`);
  return new Promise((resolve, reject) => {
    let outFd;
    let errFd;
    let child;
    try {
      outFd = fs.openSync(outPath, "w");
      errFd = fs.openSync(errPath, "w");
      child = spawn(cmd, args, { cwd, env, windowsHide: true, stdio: ["ignore", outFd, errFd] });
    } catch (err) {
      if (outFd !== undefined) fs.closeSync(outFd);
      if (errFd !== undefined) fs.closeSync(errFd);
      reject(err);
      return;
    }
    fs.closeSync(outFd);
    fs.closeSync(errFd);
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch {}
    }, timeoutMs);
    const finish = (code, signal, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const read = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return ""; } };
      const res = { code: code ?? null, signal: signal || null, stdout: read(outPath), stderr: read(errPath) };
      fs.rmSync(outPath, { force: true });
      fs.rmSync(errPath, { force: true });
      if (error || timedOut) reject(error || new Error(`Process timed out after ${timeoutMs}ms: ${cmd}`));
      else resolve(res);
    };
    child.on("error", (err) => finish(null, null, err));
    child.on("exit", (code, signal) => finish(code, signal, null));
  });
}
function downloadHttps(url, destTmp, redirects = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (err) { reject(err); return; }
    if (u.protocol !== "https:") { reject(new Error(`Anonymous downloads must use HTTPS: ${url}`)); return; }
    const req = https.get(u, { headers: { "User-Agent": USER_AGENT, Accept: "application/octet-stream" } }, (res) => {
      const status = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume();
        if (redirects >= 5) { reject(new Error(`Too many redirects downloading ${url}`)); return; }
        const next = new URL(res.headers.location, u).href;
        downloadHttps(next, destTmp, redirects + 1).then(resolve, reject);
        return;
      }
      if (status !== 200) { res.resume(); reject(new Error(`Download failed HTTP ${status}: ${url}`)); return; }
      const hash = crypto.createHash("sha256");
      const out = fs.createWriteStream(destTmp);
      let bytes = 0;
      let failed = false;
      const fail = (err) => { if (failed) return; failed = true; out.destroy(); reject(err); };
      res.on("data", (chunk) => { hash.update(chunk); bytes += chunk.length; });
      res.on("error", fail);
      out.on("error", fail);
      out.on("finish", () => { if (!failed) resolve({ sha256: hash.digest("hex"), bytes }); });
      res.pipe(out);
    });
    req.setTimeout(180000, () => req.destroy(new Error(`Download timeout: ${url}`)));
    req.on("error", reject);
  });
}
async function downloadFile(url, dest, expectedSha256 = "") {
  const tmp = `${dest}.part`;
  fs.rmSync(tmp, { force: true });
  try {
    const result = await downloadHttps(url, tmp);
    if (expectedSha256) verifyChecksum(result.sha256, expectedSha256, path.basename(dest));
    fs.rmSync(dest, { force: true });
    fs.renameSync(tmp, dest);
    return result;
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
function findCsc(env) {
  const winDir = env.SystemRoot || env.WINDIR || "C:\\Windows";
  const candidates = [
    path.join(winDir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(winDir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  throw new Error("Windows .NET Framework csc.exe not found; cannot build windowless graceful-stop helper");
}
async function prepareWindowsHelper(tempRoot, env, logDir) {
  const src = path.join(tempRoot, "winhelper.cs");
  const exe = path.join(tempRoot, "winhelper.exe");
  fs.writeFileSync(src, WIN_HELPER_CS, "utf8");
  const res = await runProcess(findCsc(env), ["/nologo", "/target:exe", `/out:${exe}`, src], { cwd: tempRoot, env, logDir, timeoutMs: 60000 });
  if (res.code !== 0 || !fs.existsSync(exe)) {
    throw new Error(`Failed to compile Windows graceful-stop helper (csc exit ${res.code}): ${res.stderr || res.stdout}`.trim());
  }
  return exe;
}
async function extractZip(zipPath, destDir, env, cwd, logDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const tar = process.platform === "win32"
    ? path.join(env.SystemRoot || env.WINDIR || "C:\\Windows", "System32", "tar.exe")
    : "tar";
  const res = await runProcess(tar, ["-xf", zipPath, "-C", destDir], { cwd, env, logDir, timeoutMs: 120000 });
  if (res.code === 0) return;
  if (process.platform !== "win32") throw new Error(`tar failed to extract ${path.basename(zipPath)} (exit ${res.code}): ${res.stderr}`);
  const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const script = `$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath ${quote(zipPath)} -DestinationPath ${quote(destDir)} -Force`;
  const ps = await runProcess("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    cwd, env, logDir, timeoutMs: 120000,
  });
  if (ps.code !== 0) throw new Error(`Failed to extract ${path.basename(zipPath)} (tar + Expand-Archive): ${ps.stderr || ps.stdout}`);
}
function requireFile(filePath, label) {
  let stat;
  try { stat = fs.statSync(filePath); } catch { throw new Error(`Missing ${label}: ${filePath}`); }
  if (!stat.isFile() || stat.size === 0) throw new Error(`Invalid or empty ${label}: ${filePath}`);
}
function readText(filePath) {
  try { return fs.readFileSync(filePath, "utf8"); } catch { return ""; }
}
function isLoopbackAddr(addr) {
  const s = String(addr || "").trim();
  let host = "";
  let port = NaN;
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    if (end < 0 || s[end + 1] !== ":") return false;
    host = s.slice(1, end);
    port = Number(s.slice(end + 2));
  } else {
    const idx = s.lastIndexOf(":");
    if (idx < 1) return false;
    host = s.slice(0, idx);
    port = Number(s.slice(idx + 1));
  }
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
  const lower = host.toLowerCase();
  return lower === "localhost" || lower === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower);
}
function readServerState(serverJsonPath) {
  try { return JSON.parse(fs.readFileSync(serverJsonPath, "utf8")); } catch { return null; }
}
async function spawnWaitHidden(cmd, args, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(cmd, args, { windowsHide: true, stdio: "ignore" }); } catch { resolve(null); return; }
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, timeoutMs);
    child.on("error", () => { clearTimeout(timer); resolve(null); });
    child.on("exit", (code) => { clearTimeout(timer); resolve(code); });
  });
}
async function forceKillPid(pid) {
  if (!pid) return;
  try { process.kill(pid, "SIGKILL"); } catch {}
  if (process.platform === "win32") await spawnWaitHidden("taskkill", ["/F", "/T", "/PID", String(pid)]);
}
async function startServerWindows(ctx, cliPath, dbPath, serveCwd) {
  const stateFile = path.join(ctx.tempRoot, `winhost-${++ctx.seq}.state`);
  const host = spawn(ctx.winHelper, ["host", stateFile, serveCwd, cliPath, "serve", "--addr", "127.0.0.1:0", "--data", dbPath], {
    cwd: ctx.tempRoot, env: ctx.env, windowsHide: true, stdio: "ignore",
  });
  host.on("error", () => {});
  const hostExit = new Promise((resolve) => host.on("exit", (code) => resolve(code)));
  const deadline = Date.now() + 10000;
  let pid = 0;
  while (Date.now() < deadline) {
    const raw = readText(stateFile);
    const m = raw.match(/(?:^|;)pid=(\d+)/);
    if (m) { pid = Number(m[1]); break; }
    if (raw.includes("error=")) throw new Error(`Windows helper failed to launch clowder serve: ${raw}`);
    await sleep(60);
  }
  if (!pid) throw new Error("Windows helper did not report target pid");
  const readExit = () => {
    const raw = readText(stateFile);
    const m = raw.match(/;code=(\d+)/);
    return m ? { code: Number(m[1]), exited: /exited=1/.test(raw), raw } : null;
  };
  return {
    pid,
    hostPid: host.pid,
    isExited: () => host.exitCode !== null || /exited=1/.test(readText(stateFile)),
    waitExit: async (timeoutMs) => {
      const res = await Promise.race([hostExit.then(() => "exited"), sleep(timeoutMs).then(() => "timeout")]);
      return res === "exited" ? readExit() : null;
    },
    forceKill: async () => {
      await forceKillPid(pid);
      const res = await Promise.race([hostExit.then(() => "exited"), sleep(2000).then(() => "timeout")]);
      if (res !== "exited") await forceKillPid(host.pid);
    },
    logs: () => readText(path.join(path.dirname(dbPath), "server.log")),
  };
}
function startServerUnix(ctx, cliPath, dbPath, serveCwd) {
  const id = ++ctx.seq;
  const outPath = path.join(ctx.logDir, `serve-${id}.out.log`);
  const errPath = path.join(ctx.logDir, `serve-${id}.err.log`);
  const outFd = fs.openSync(outPath, "w");
  const errFd = fs.openSync(errPath, "w");
  let child;
  try {
    child = spawn(cliPath, ["serve", "--addr", "127.0.0.1:0", "--data", dbPath], {
      cwd: serveCwd, env: ctx.env, windowsHide: true, stdio: ["ignore", outFd, errFd],
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  child.on("error", () => {});
  const exitPromise = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal, exited: true })));
  return {
    pid: child.pid,
    isExited: () => child.exitCode !== null || child.signalCode !== null,
    terminate: () => { try { child.kill("SIGTERM"); } catch {} },
    waitExit: async (timeoutMs) => {
      const res = await Promise.race([exitPromise, sleep(timeoutMs).then(() => null)]);
      return res;
    },
    forceKill: async () => {
      if (child.exitCode === null && child.signalCode === null) { try { child.kill("SIGKILL"); } catch {} }
      await Promise.race([exitPromise, sleep(2000)]);
    },
    logs: () => `${readText(outPath)}\n${readText(errPath)}`,
  };
}
async function waitForServerState(serverJsonPath, handle, dbPath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    if (handle.isExited()) throw new Error("clowder serve exited before publishing server.json");
    const state = readServerState(serverJsonPath);
    if (state && state.pid === handle.pid) {
      last = state;
      const sameDb = String(state.dataPath || "").trim() !== "" &&
        path.resolve(String(state.dataPath)) === path.resolve(dbPath);
      if (sameDb && isLoopbackAddr(state.addr)) return state;
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for valid server.json (pid=${handle.pid}, last=${JSON.stringify(last)})`);
}
async function waitHealthy(baseUrl, expectedTag, timeoutMs, isExited) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (isExited()) throw new Error("clowder serve exited before /api/v1/health passed");
    try {
      const res = await rawRequest(`${baseUrl}/api/v1/health`, { headers: { Accept: "application/json" }, timeoutMs: 5000 });
      verifyHealthResponse(expectedTag, res.status, res.body);
      return;
    } catch (err) {
      lastErr = err;
      await sleep(150);
    }
  }
  throw new Error(`Timed out waiting for /api/v1/health: ${lastErr ? lastErr.message : "no response"}`);
}
async function startServer(ctx, cliPath, dbPath, serveCwd, expectedTag) {
  const serverJsonPath = path.join(path.dirname(dbPath), "server.json");
  fs.rmSync(serverJsonPath, { force: true });
  const handle = process.platform === "win32"
    ? await startServerWindows(ctx, cliPath, dbPath, serveCwd)
    : startServerUnix(ctx, cliPath, dbPath, serveCwd);
  try {
    const state = await waitForServerState(serverJsonPath, handle, dbPath, 30000);
    const baseUrl = `http://${state.addr}`;
    await waitHealthy(baseUrl, expectedTag, 30000, handle.isExited);
    return { handle, state, baseUrl };
  } catch (err) {
    await handle.forceKill().catch(() => {});
    const logs = (handle.logs() || "").trim().slice(-2000);
    throw new Error(`${err.message}${logs ? `\n--- server logs ---\n${logs}` : ""}`);
  }
}
async function stopServerGracefully(ctx, handle) {
  if (process.platform === "win32") {
    const outFile = path.join(ctx.tempRoot, `ctrlbreak-${++ctx.seq}.txt`);
    const res = await runProcess(ctx.winHelper, ["ctrlbreak", String(handle.pid), outFile], {
      cwd: ctx.tempRoot, env: ctx.env, logDir: ctx.logDir, timeoutMs: 10000,
    });
    const info = readText(outFile).trim();
    if (res.code !== 0 || !/sent=1/.test(info)) {
      throw new Error(`Windows graceful stop failed (helper exit ${res.code}): ${info || res.stderr}`);
    }
    const exit = await handle.waitExit(20000);
    if (!exit) throw new Error(`Timed out waiting for clowder serve pid=${handle.pid} after CTRL_BREAK_EVENT`);
    if (exit.code !== 0 || !exit.exited) throw new Error(`clowder serve did not exit gracefully after CTRL_BREAK_EVENT: ${exit.raw}`);
    return { exitCode: exit.code, detail: info };
  }
  handle.terminate();
  const exit = await handle.waitExit(15000);
  if (!exit) throw new Error(`Timed out waiting for clowder serve pid=${handle.pid} after SIGTERM`);
  if (exit.code !== 0 || exit.signal !== null) {
    throw new Error(`clowder serve did not exit gracefully after SIGTERM: code=${exit.code} signal=${exit.signal}`);
  }
  return { exitCode: exit.code, detail: "SIGTERM" };
}
export async function verifyRelease({ tag: requestedTag = "", log = console.log } = {}) {
  const tag = requestedTag ? validateTag(requestedTag) : await resolveLatestTag();
  log(`[verify-release] target tag: ${tag}`);
  return withTempRoot(async (tempRoot) => {
    const logDir = path.join(tempRoot, "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const ctx = { tempRoot, logDir, seq: 0, env: buildIsolatedEnv(tempRoot), winHelper: null };
    return runReleaseSmoke(ctx, tag, log);
  }, () => log("[verify-release] ✓ temp dir removed"));
}
async function runReleaseSmoke(ctx, tag, log) {
  const { tempRoot, logDir, env } = ctx;
    const downloads = path.join(tempRoot, "downloads");
    fs.mkdirSync(downloads, { recursive: true });
    const assetBase = `https://github.com/${REPO}/releases/download/${tag}`;
    log("[verify-release] 1/6 anonymous checksums.txt download");
    const checksumsPath = path.join(downloads, "checksums.txt");
    const checksumsDl = await downloadFile(`${assetBase}/checksums.txt`, checksumsPath);
    const checksums = parseChecksumIndex(fs.readFileSync(checksumsPath, "utf8"));
    log(`[verify-release] ✓ checksums.txt entries=${checksums.size} sha256=${checksumsDl.sha256}`);
    let cliPath;
    if (process.platform === "win32") {
      log("[verify-release] 2/6 download + verify + extract Windows CLI/desktop zips");
      const cliZipName = `clowder_${tag}_windows_amd64.zip`;
      const desktopZipName = `Clowder-AI_${tag}_windows_amd64.zip`;
      const cliExpected = requireChecksum(checksums, cliZipName);
      const cliZipPath = path.join(downloads, cliZipName);
      const cliDl = await downloadFile(`${assetBase}/${cliZipName}`, cliZipPath, cliExpected);
      log(`[verify-release] ✓ ${cliZipName} sha256=${cliDl.sha256} bytes=${cliDl.bytes}`);
      const desktopShaName = `${desktopZipName}.sha256`;
      const desktopShaPath = path.join(downloads, desktopShaName);
      await downloadFile(`${assetBase}/${desktopShaName}`, desktopShaPath);
      const desktopIndex = parseChecksumIndex(fs.readFileSync(desktopShaPath, "utf8"));
      const desktopExpected = requireChecksum(desktopIndex, desktopZipName);
      const desktopZipPath = path.join(downloads, desktopZipName);
      const desktopDl = await downloadFile(`${assetBase}/${desktopZipName}`, desktopZipPath, desktopExpected);
      log(`[verify-release] ✓ ${desktopZipName} sha256=${desktopDl.sha256} bytes=${desktopDl.bytes}`);
      const cliExtract = path.join(tempRoot, "extract-cli");
      const desktopExtract = path.join(tempRoot, "extract-desktop");
      await extractZip(cliZipPath, cliExtract, env, tempRoot, logDir);
      await extractZip(desktopZipPath, desktopExtract, env, tempRoot, logDir);
      cliPath = path.join(cliExtract, "clowder.exe");
      requireFile(cliPath, `${cliZipName} root clowder.exe`);
      requireFile(path.join(desktopExtract, "clowder-desktop.exe"), `${desktopZipName} root clowder-desktop.exe`);
      requireFile(path.join(desktopExtract, "clowder.exe"), `${desktopZipName} root clowder.exe`);
      log("[verify-release] ✓ Windows zip structure: CLI(zip)->clowder.exe; desktop(zip)->clowder-desktop.exe+clowder.exe");
      ctx.winHelper = await prepareWindowsHelper(tempRoot, env, logDir);
    } else {
      log("[verify-release] 2/6 install via scripts/install.sh into isolated CLOWDER_INSTALL_DIR");
      const installDir = path.join(tempRoot, "install");
      fs.mkdirSync(installDir, { recursive: true });
      const osName = process.platform === "darwin" ? "darwin" : "linux";
      const arch = process.arch === "arm64" ? "arm64" : "amd64";
      const archiveName = `clowder_${tag}_${osName}_${arch}.tar.gz`;
      requireChecksum(checksums, archiveName);
      const installScript = path.join(path.dirname(fileURLToPath(import.meta.url)), "install.sh");
      const installEnv = { ...env, CLOWDER_INSTALL_DIR: installDir, CLOWDER_VERSION: tag, CLOWDER_REPO: REPO };
      const res = await runProcess("sh", [installScript], { cwd: tempRoot, env: installEnv, logDir, timeoutMs: 300000 });
      if (res.code !== 0) throw new Error(`scripts/install.sh failed (exit ${res.code}): ${res.stderr || res.stdout}`);
      cliPath = path.join(installDir, "clowder");
      requireFile(cliPath, "installed clowder CLI");
      log(`[verify-release] ✓ scripts/install.sh installed ${archiveName} into isolated dir`);
    }
    log("[verify-release] 3/6 clowder version exact match");
    const verRes = await runProcess(cliPath, ["version"], { cwd: tempRoot, env, logDir, timeoutMs: 20000 });
    if (verRes.code !== 0) throw new Error(`clowder version failed (exit ${verRes.code}): ${verRes.stderr || verRes.stdout}`);
    verifyVersionOutput(verRes.stdout, tag);
    log(`[verify-release] ✓ version: ${verRes.stdout.trim()}`);
    const dataDir = path.join(tempRoot, "data");
    const dbPath = path.join(dataDir, "smoke.db");
    const serveCwd = path.join(tempRoot, "cwd-serve");
    const projectPath = path.join(tempRoot, "cwd-project", "smoke-project");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(serveCwd, { recursive: true });
    fs.mkdirSync(projectPath, { recursive: true });
  const projectName = `smoke-${crypto.randomBytes(4).toString("hex")}`;
  let handle = null;
  try {
    log("[verify-release] 4/6 isolated serve #1: health + HTML/assets");
    const run1 = await startServer(ctx, cliPath, dbPath, serveCwd, tag);
    handle = run1.handle;
    const surface1 = await verifyServerSurface(run1.baseUrl, tag);
    log(`[verify-release] ✓ run1 pid=${handle.pid} addr=${run1.state.addr} health=${surface1.health.status} root=${surface1.rootStatus} assets=${surface1.assets.length} [${surface1.assets.map((a) => `${a.ref}(${a.contentType},${a.bytes}B)`).join(", ")}]`);
    log("[verify-release] 5/6 lightweight project write/read");
    const project = await verifyProjectWriteRead(run1.baseUrl, { name: projectName, path: projectPath });
    log(`[verify-release] ✓ project created id=${project.id} name=${project.name} path=${project.path}`);
    log("[verify-release] 6/6 graceful stop #1 + restart persistence");
    const stop1 = await stopServerGracefully(ctx, handle);
    handle = null;
    log(`[verify-release] ✓ run1 graceful stop exit=${stop1.exitCode} (${stop1.detail})`);
    const run2 = await startServer(ctx, cliPath, dbPath, serveCwd, tag);
    handle = run2.handle;
    if (run2.handle.pid === run1.handle.pid) throw new Error("Second server start reused the same PID");
    const persisted = await verifyProjectPersisted(run2.baseUrl, project);
    log(`[verify-release] ✓ run2 pid=${run2.handle.pid} addr=${run2.state.addr} health=200 persisted id=${persisted.id} name=${persisted.name} path=${persisted.path}`);
    const stop2 = await stopServerGracefully(ctx, handle);
    handle = null;
    log(`[verify-release] ✓ run2 graceful stop exit=${stop2.exitCode} (${stop2.detail})`);
    log(`[verify-release] PASS ${tag}: anonymous download + checksums + install/extract + version + serve/assets + write/read + graceful restart persistence`);
    return { tag, project, pid1: run1.handle.pid, pid2: run2.handle.pid, addr1: run1.state.addr, addr2: run2.state.addr };
  } finally {
    if (handle) await handle.forceKill().catch(() => {});
  }
}
function usage() {
  console.log("Usage: node scripts/verify-public-release.mjs [--tag vX.Y.Z]\n\nWithout --tag, resolves the public latest release via HTTPS redirect (anonymous).");
}
async function main() {
  let tag = "";
  try {
    for (let i = 2; i < process.argv.length; i++) {
      const a = process.argv[i];
      if (a === "-h" || a === "--help") { usage(); return; }
      if (a === "--tag" || a.startsWith("--tag=")) {
        tag = a === "--tag" ? process.argv[++i] : a.slice(6);
        if (!tag) throw new Error("--tag requires a value");
      } else throw new Error(`Unknown argument: ${a}`);
    }
    if (tag) validateTag(tag);
  } catch (err) {
    console.error(`[verify-release] ${err.message}`); usage(); process.exitCode = 2; return;
  }
  try { await verifyRelease({ tag }); } catch (err) {
    console.error(`[verify-release] FAIL: ${err.message}`); process.exitCode = 1;
  }
}
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();