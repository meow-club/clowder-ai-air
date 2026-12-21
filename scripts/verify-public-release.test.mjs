import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import {
  buildIsolatedEnv,
  extractAssetRefs,
  parseChecksumIndex,
  parseTagFromReleaseLocation,
  requireChecksum,
  resolveLatestTag,
  validateTag,
  verifyAssetResponse,
  verifyChecksum,
  verifyHealthResponse,
  verifyProjectPersisted,
  verifyProjectPresence,
  verifyProjectWriteRead,
  verifyServerSurface,
  verifyVersionOutput,
  withTempRoot,
} from "./verify-public-release.mjs";

// Real v2.0.47 public release samples (anonymous download).
const REAL_CHECKSUMS = [
  "ab38b5ba85792b16f1662e8aecabadbd5b72907522cbc4583324bac6745fbb48  clowder_v2.0.47_darwin_arm64.tar.gz",
  "1774681e7901ca6c9126fcaaf2e6fe9c464b91e184095bc1a13d7039935f1c51  clowder_v2.0.47_linux_amd64.tar.gz",
  "bfa916bc80865883a778ed891ec63b22e938478f1ed39f5ed7937195f0df228e  clowder_v2.0.47_linux_arm64.tar.gz",
  "ed5bc41f323259d4ccd84c0c5a23c851210fbffc5f31312672379e127f57c408  clowder_v2.0.47_windows_amd64.zip",
].join("\n") + "\n";
const REAL_DESKTOP_SHA256 = "0320cade4f45ce63db315872c33cf0455bdb359fc7d772c6b9f33d30e86f1bf4  Clowder-AI_v2.0.47_windows_amd64.zip\n";
const REAL_VERSION_OUTPUT = "clowder v2.0.47 (0515518, 2026-12-21T14:58:32Z, windows/amd64)\n";

test("real checksums.txt and .zip.sha256 parse and enforce exact filename/hash", () => {
  const checksums = parseChecksumIndex(REAL_CHECKSUMS);
  assert.equal(checksums.size, 4);
  assert.equal(
    requireChecksum(checksums, "clowder_v2.0.47_windows_amd64.zip"),
    "ed5bc41f323259d4ccd84c0c5a23c851210fbffc5f31312672379e127f57c408",
  );
  const desktop = parseChecksumIndex(REAL_DESKTOP_SHA256);
  const desktopHash = requireChecksum(desktop, "Clowder-AI_v2.0.47_windows_amd64.zip");
  assert.equal(desktopHash, "0320cade4f45ce63db315872c33cf0455bdb359fc7d772c6b9f33d30e86f1bf4");
  assert.equal(verifyChecksum(desktopHash.toUpperCase(), desktopHash, "desktop zip"), desktopHash);

  assert.throws(() => verifyChecksum("0".repeat(64), desktopHash, "desktop zip"), /Checksum mismatch/);
  assert.throws(() => verifyChecksum("not-a-hash", desktopHash, "desktop zip"), /Invalid actual SHA256/);
  assert.throws(() => verifyChecksum(desktopHash, "f".repeat(64), "desktop zip"), /Checksum mismatch/);

  assert.throws(() => requireChecksum(checksums, "Clowder-AI_v2.0.47_windows_amd64.zip"), /Checksum entry missing/);
  assert.throws(() => requireChecksum(checksums, "clowder_v2.0.47_windows_arm64.zip"), /Checksum entry missing/);
  assert.throws(() => requireChecksum(desktop, "Clowder-AI_v2.0.47_windows_amd64-installer.exe"), /Checksum entry missing/);
  assert.throws(() => requireChecksum(desktop, "../Clowder-AI_v2.0.47_windows_amd64.zip"), /Invalid asset filename/);
  assert.throws(() => parseChecksumIndex("deadbeef  clowder_v2.0.47_windows_amd64.zip\n"), /Invalid checksum line/);
  assert.throws(() => parseChecksumIndex("\n\n"), /Checksum file is empty/);
});

test("version output requires exact tag match (v2.0.4 must not pass v2.0.47)", () => {
  assert.equal(validateTag("v2.0.47"), "v2.0.47");
  assert.equal(validateTag("v2.1.0-beta.1"), "v2.1.0-beta.1");
  assert.throws(() => validateTag("2.0.47"), /Invalid release tag/);
  assert.throws(() => validateTag("v2.0.47/../../evil"), /Invalid release tag/);

  assert.equal(verifyVersionOutput(REAL_VERSION_OUTPUT, "v2.0.47"), "v2.0.47");
  assert.throws(
    () => verifyVersionOutput("clowder v2.0.4 (abcdef0, 2026-01-01T00:00:00Z, windows/amd64)\n", "v2.0.47"),
    /Version mismatch/,
  );
  assert.throws(
    () => verifyVersionOutput("clowder v2.0.47 (abcdef0, 2026-01-01T00:00:00Z, linux/amd64)\n", "v2.0.4"),
    /Version mismatch/,
  );
  assert.throws(() => verifyVersionOutput("something else\n", "v2.0.47"), /Unexpected version output/);
  assert.throws(() => verifyVersionOutput("", "v2.0.47"), /Unexpected version output/);
});

test("index.html asset refs require JS+CSS and reject HTML masquerading on assets", () => {
  const html = `<!doctype html><html><head><link rel="stylesheet" crossorigin href="/assets/index-def456.css"></head>` +
    `<body><div id="root"></div><script type="module" crossorigin src="/assets/index-abc123.js"></script></body></html>`;
  assert.deepEqual(extractAssetRefs(html), ["/assets/index-def456.css", "/assets/index-abc123.js"]);
  assert.deepEqual(extractAssetRefs(html).sort(), ["/assets/index-abc123.js", "/assets/index-def456.css"]);
  assert.throws(() => extractAssetRefs(`<script src="/assets/index-abc123.js"></script>`), /missing bundled \/assets\/\*\.css/);
  assert.throws(() => extractAssetRefs(`<link rel="stylesheet" href="/assets/index-def456.css">`), /missing bundled \/assets\/\*\.js/);
  assert.throws(() => extractAssetRefs(`<script src="/assets/../secret.js"></script><link rel="stylesheet" href="/assets/a.css">`), /Invalid asset reference/);

  assert.equal(verifyAssetResponse("/assets/index-abc123.js", 200, "text/javascript; charset=utf-8", "console.log(1)").bytes, 14);
  assert.equal(verifyAssetResponse("/assets/index-def456.css", 200, "text/css; charset=utf-8", "body{margin:0}").bytes, 14);
  assert.throws(() => verifyAssetResponse("/assets/index-abc123.js", 200, "text/html; charset=utf-8", "<!doctype html><html></html>"), /HTML Content-Type/);
  assert.throws(() => verifyAssetResponse("/assets/index-abc123.js", 200, "text/javascript", "<!doctype html><html></html>"), /HTML body/);
  assert.throws(() => verifyAssetResponse("/assets/index-abc123.js", 404, "text/javascript", "console.log(1)"), /HTTP 404/);
  assert.throws(() => verifyAssetResponse("/assets/index-abc123.js", 200, "text/javascript", ""), /empty body/);

  assert.equal(verifyHealthResponse("v2.0.47", 200, JSON.stringify({ status: "ok", version: "v2.0.47" })).version, "v2.0.47");
  assert.throws(() => verifyHealthResponse("v2.0.47", 500, "{}"), /HTTP 500/);
  assert.throws(() => verifyHealthResponse("v2.0.47", 200, JSON.stringify({ status: "ok", version: "v2.0.4" })), /version mismatch/);
});

test("isolated env clears CLOWDER_* / tokens and redirects HOME/TEMP/XDG into temp root", async () => {
  await withTempRoot(async (root) => {
    const env = buildIsolatedEnv(root, {
      PATH: "C:\\Windows\\System32",
      KEEP_ME: "1",
      CLOWDER_HOST_HOME: "/real/home",
      clowder_data_path: "/real/db",
      CLOWDER_API_URL: "http://127.0.0.1:3030",
      CLOWDER_TOPIC_ID: "topic-1",
      GH_TOKEN: "ghp_secret",
      GITHUB_TOKEN: "ghp_secret2",
      HOME: "/real/home",
      USERPROFILE: "/real/home",
      APPDATA: "/real/appdata",
      LOCALAPPDATA: "/real/localappdata",
      TEMP: "/real/tmp",
      TMP: "/real/tmp",
      XDG_CACHE_HOME: "/real/cache",
    });
    assert.equal(env.KEEP_ME, "1");
    assert.equal(env.PATH, "C:\\Windows\\System32");
    for (const key of Object.keys(env)) assert.ok(!/^CLOWDER_/i.test(key), `leaked ${key}`);
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
    for (const key of [
      "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
      "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
      "TMPDIR", "TEMP", "TMP",
    ]) {
      assert.ok(env[key].startsWith(root), `${key} must be inside temp root, got ${env[key]}`);
      assert.ok(fs.existsSync(env[key]), `${key} directory must exist`);
    }
  });
});

test("persisted project presence rejects missing record and field mismatches", () => {
  const expected = { id: "proj-1", name: "smoke", path: "/tmp/smoke-project" };
  const ok = { projects: [{ id: "proj-1", name: "smoke", path: "/tmp/smoke-project" }] };
  assert.equal(verifyProjectPresence(JSON.stringify(ok), expected).id, "proj-1");
  assert.throws(() => verifyProjectPresence({ projects: [{ id: "other", name: "smoke", path: "/tmp/smoke-project" }] }, expected), /missing from/);
  assert.throws(() => verifyProjectPresence({ projects: [] }, expected), /missing from/);
  assert.throws(() => verifyProjectPresence({ projects: [{ id: "proj-1", name: "wrong", path: "/tmp/smoke-project" }] }, expected), /name mismatch/);
  assert.throws(() => verifyProjectPresence({ projects: [{ id: "proj-1", name: "smoke", path: "/tmp/other" }] }, expected), /path mismatch/);
  assert.throws(() => verifyProjectPresence({ nope: true }, expected), /missing projects array/);
});

test("offline HTTP stub covers health/assets, write/read, HTML spoof and missing persistence", async () => {
  await withTempRoot(async (root) => {
    const projects = [];
    let spoofAsset = false;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/v1/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", version: "v2.0.47" }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><link rel="stylesheet" href="/assets/index-def456.css"><script type="module" src="/assets/index-abc123.js"></script>`);
        return;
      }
      if (req.method === "GET" && url.pathname === "/assets/index-abc123.js") {
        if (spoofAsset) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<!doctype html><html>spa fallback</html>");
        } else {
          res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
          res.end("console.log('ok');");
        }
        return;
      }
      if (req.method === "GET" && url.pathname === "/assets/index-def456.css") {
        res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
        res.end("body{margin:0}");
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/projects") {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          const input = JSON.parse(body);
          const created = { id: "p-1", name: input.name, path: input.path, topicGroups: [] };
          projects.push(created);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify(created));
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v1/projects") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ projects }));
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const surface = await verifyServerSurface(base, "v2.0.47");
      assert.equal(surface.health.status, "ok");
      assert.equal(surface.rootStatus, 200);
      assert.equal(surface.assets.length, 2);

      const projectPath = path.join(root, "smoke-project");
      fs.mkdirSync(projectPath, { recursive: true });
      const project = await verifyProjectWriteRead(base, { name: "smoke", path: projectPath });
      assert.equal(project.id, "p-1");
      const persisted = await verifyProjectPersisted(base, project);
      assert.equal(persisted.name, "smoke");

      projects.length = 0;
      await assert.rejects(verifyProjectPersisted(base, project), /missing from \/api\/v1\/projects/);

      spoofAsset = true;
      await assert.rejects(verifyServerSurface(base, "v2.0.47"), /HTML Content-Type/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("temp root cleanup runs on success and error paths", async () => {
  let successRoot = "";
  const result = await withTempRoot(async (root) => {
    successRoot = root;
    fs.writeFileSync(path.join(root, "partial.part"), "data");
    return "done";
  });
  assert.equal(result, "done");
  assert.equal(fs.existsSync(successRoot), false);

  let failRoot = "";
  let cleanups = 0;
  await assert.rejects(
    withTempRoot(async (root) => {
      failRoot = root;
      fs.mkdirSync(path.join(root, "nested"));
      fs.writeFileSync(path.join(root, "nested", "partial.part"), "data");
      throw new Error("simulated failure");
    }, () => { cleanups += 1; }),
    /simulated failure/,
  );
  assert.equal(fs.existsSync(failRoot), false);
  assert.equal(cleanups, 1);
});

test("latest-tag resolution prefers HTTPS redirect and falls back to anonymous API", async () => {
  assert.equal(
    parseTagFromReleaseLocation("https://github.com/meow-club/clowder-ai-air/releases/tag/v2.0.47"),
    "v2.0.47",
  );
  assert.equal(
    parseTagFromReleaseLocation("https://github.com/meow-club/clowder-ai-air/releases/tag/v2.1.0-beta.1"),
    "v2.1.0-beta.1",
  );
  assert.equal(parseTagFromReleaseLocation("https://github.com/other/repo/releases/tag/v2.0.47"), "");
  assert.equal(parseTagFromReleaseLocation("https://evil.example/meow-club/clowder-ai-air/releases/tag/v2.0.47"), "");
  assert.equal(parseTagFromReleaseLocation(""), "");

  const calls = [];
  const redirectTag = await resolveLatestTag({
    request: async (url, opts) => {
      calls.push({ url, headers: opts.headers });
      return {
        status: 302,
        headers: { location: "https://github.com/meow-club/clowder-ai-air/releases/tag/v2.0.47" },
        body: Buffer.alloc(0),
      };
    },
  });
  assert.equal(redirectTag, "v2.0.47");
  assert.equal(calls.length, 1);
  assert.ok(!Object.keys(calls[0].headers).some((k) => /authorization/i.test(k)));

  const apiCalls = [];
  const fallbackTag = await resolveLatestTag({
    request: async (url, opts) => {
      apiCalls.push({ url, headers: opts.headers });
      if (url.includes("/releases/latest") && url.includes("api.github.com")) {
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ tag_name: "v2.0.48-beta.1" })) };
      }
      return { status: 200, headers: {}, body: Buffer.alloc(0) };
    },
  });
  assert.equal(fallbackTag, "v2.0.48-beta.1");
  assert.equal(apiCalls.length, 2);
  assert.ok(apiCalls.every((c) => !Object.keys(c.headers).some((k) => /authorization/i.test(k))));
});
