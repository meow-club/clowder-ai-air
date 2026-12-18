import assert from "node:assert/strict";
import test from "node:test";
import {
  cancelOneCLI,
  checkCLIUpdatesNow,
  dismissCLIUpdateNotice,
  fetchCLIUpdatesOnce,
  getCLIUpdateState,
  installOneCLI,
  isVersionNewer,
  resetCLIUpdateForTest,
  setCLIAutoCheck,
  upgradeOneCLI,
} from "../src/lib/cliUpdate.ts";

function installMockGlobals(fetchImpl: typeof fetch) {
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origFetch = globalThis.fetch;

  (globalThis as Record<string, unknown>).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  globalThis.fetch = fetchImpl;

  return () => {
    (globalThis as Record<string, unknown>).window = origWindow;
    globalThis.fetch = origFetch;
  };
}

test("isVersionNewer mirrors backend semver ordering and prerelease rules", () => {
  assert.equal(isVersionNewer("2.1.349", "2.1.348"), true);
  assert.equal(isVersionNewer("2.1.348", "2.1.348"), false);
  assert.equal(isVersionNewer("v2.1.348", "2.1.348"), false);
  assert.equal(isVersionNewer("2.1.347", "2.1.348"), false);
  assert.equal(isVersionNewer("2.1.348", "2.1.348-beta.1"), true);
  assert.equal(isVersionNewer("2.1.348-beta.1", "2.1.348"), false);
  assert.equal(isVersionNewer("2.1.348-beta.10", "2.1.348-beta.2"), true);
  assert.equal(isVersionNewer("2.1.348-rc.1", "2.1.348-beta.9"), true);
  assert.equal(isVersionNewer("", "1.0.0"), false);
  assert.equal(isVersionNewer("1.0.0", ""), false);
});

test("cliUpdate persists per-CLI O(1) dismiss watermarks across restarts and partial upgrades", async () => {
  let latestClaude = "2.1.348";
  let codexUpdatable = true;
  let latestCodex = "0.50.0";
  const persistedDismissed: Record<string, string> = {};
  let lastDismissPayload: Record<string, string> | null = null;

  const makeSnapshot = () => {
    const clis = [
      {
        id: "claude",
        label: "Claude Code",
        binary: "claude",
        installed: true,
        version: "2.1.341",
        latest: latestClaude,
        updateAvailable: isVersionNewer(latestClaude, "2.1.341"),
        state: "idle",
      },
      {
        id: "codex",
        label: "Codex",
        binary: "codex",
        installed: true,
        version: codexUpdatable ? "0.49.0" : latestCodex,
        latest: latestCodex,
        updateAvailable: codexUpdatable,
        state: "idle",
      },
    ];
    return {
      autoCheck: true,
      checking: false,
      updatableCount: clis.filter((c) => c.updateAvailable).length,
      dismissedVersions: { ...persistedDismissed },
      clis,
    };
  };

  const cleanup = installMockGlobals((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/v1/cli-updates") && (!init?.method || init.method === "GET")) {
      return new Response(JSON.stringify(makeSnapshot()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/api/v1/cli-updates/dismiss") && init?.method === "POST") {
      const parsed = JSON.parse(String(init.body || "{}")) as { versions?: Record<string, string> };
      lastDismissPayload = parsed.versions ?? {};
      for (const [id, ver] of Object.entries(lastDismissPayload)) {
        const prev = persistedDismissed[id];
        if (!prev || isVersionNewer(ver, prev)) {
          persistedDismissed[id] = ver;
        }
      }
      return new Response(JSON.stringify(makeSnapshot()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/api/v1/cli-updates/auto-check") && init?.method === "PUT") {
      return new Response(JSON.stringify({ enabled: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/api/v1/cli-updates/check") && init?.method === "POST") {
      return new Response(JSON.stringify(makeSnapshot()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/api/v1/cli-updates/codex/upgrade") && init?.method === "POST") {
      const parsed = JSON.parse(String(init.body || "{}")) as { force?: boolean };
      if (!parsed.force) {
        return new Response(
          JSON.stringify({
            code: "working_topics",
            error: "Codex 正在被使用中",
            workingTopics: [{ topicId: "t1", title: "测试话题" }],
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          autoCheck: true,
          checking: false,
          updatableCount: 0,
          clis: [],
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/api/v1/cli-updates/gemini/install") && init?.method === "POST") {
      return new Response(
        JSON.stringify({
          autoCheck: true,
          checking: false,
          updatableCount: 0,
          clis: [
            {
              id: "gemini",
              label: "Gemini CLI",
              binary: "gemini",
              installed: false,
              updateAvailable: false,
              state: "installing",
              step: "正在运行 npm…",
              progress: 20,
              install: {
                canInstall: true,
                method: "npm",
                methodLabel: "npm",
                source: "npmjs.org",
                command: "npm install -g @google/gemini-cli",
                terminalLabel: "终端",
              },
            },
          ],
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch);

  try {
    resetCLIUpdateForTest();
    await fetchCLIUpdatesOnce();
    assert.equal(getCLIUpdateState().loaded, true);
    assert.equal(getCLIUpdateState().dismissed, false);
    assert.deepEqual(
      getCLIUpdateState().noticeableCLIs.map((c) => c.id),
      ["claude", "codex"],
    );

    // Dismissing persists one watermark per CLI and hides the notice immediately.
    await dismissCLIUpdateNotice();
    assert.deepEqual(lastDismissPayload, { claude: "2.1.348", codex: "0.50.0" });
    assert.equal(getCLIUpdateState().dismissed, true);
    assert.equal(getCLIUpdateState().noticeableCLIs.length, 0);

    // Simulating a full client restart (no sessionStorage/localStorage): stays suppressed.
    resetCLIUpdateForTest();
    await fetchCLIUpdatesOnce();
    assert.equal(getCLIUpdateState().dismissed, true);
    assert.equal(getCLIUpdateState().noticeableCLIs.length, 0);

    // Upgrading codex alone must NOT re-surface the already-dismissed claude 2.1.348.
    codexUpdatable = false;
    delete persistedDismissed.codex;
    await fetchCLIUpdatesOnce();
    assert.equal(getCLIUpdateState().dismissed, true);
    assert.equal(getCLIUpdateState().noticeableCLIs.length, 0);

    // A newer release for codex surfaces ONLY codex, keeping claude 2.1.348 muted.
    codexUpdatable = true;
    latestCodex = "0.51.0";
    await checkCLIUpdatesNow(true);
    assert.equal(getCLIUpdateState().dismissed, false);
    assert.deepEqual(
      getCLIUpdateState().noticeableCLIs.map((c) => `${c.id}:${c.latest}`),
      ["codex:0.51.0"],
    );

    // Dismissing now only sends the newly surfaced codex version (claude stays at 2.1.348).
    await dismissCLIUpdateNotice();
    assert.deepEqual(lastDismissPayload, { codex: "0.51.0" });
    assert.equal(persistedDismissed.claude, "2.1.348");
    assert.equal(persistedDismissed.codex, "0.51.0");

    // A newer release for claude re-surfaces claude and overwrites its single watermark slot.
    latestClaude = "2.1.349";
    await checkCLIUpdatesNow(true);
    assert.deepEqual(
      getCLIUpdateState().noticeableCLIs.map((c) => `${c.id}:${c.latest}`),
      ["claude:2.1.349"],
    );
    await dismissCLIUpdateNotice();
    assert.equal(persistedDismissed.claude, "2.1.349");

    // Working-topic 409 conflict returns structured topics without throwing.
    const blocked = await upgradeOneCLI("codex", false);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.workingTopics.length, 1);
      assert.equal(blocked.workingTopics[0].topicId, "t1");
    }

    const forced = await upgradeOneCLI("codex", true);
    assert.equal(forced.ok, true);

    await setCLIAutoCheck(false);
    assert.equal(getCLIUpdateState().snapshot.autoCheck, false);

    const instRes = await installOneCLI("gemini");
    assert.equal(instRes.ok, true);
    assert.equal(getCLIUpdateState().snapshot.clis[0]?.state, "installing");
    assert.equal(getCLIUpdateState().snapshot.clis[0]?.progress, 20);
  } finally {
    resetCLIUpdateForTest();
    cleanup();
  }
});

test("cliUpdate keeps optimistic dismissal when a stale poll arrives before dismiss completes", async () => {
  let resolveDismiss: ((res: Response) => void) | null = null;
  const snapshot = (dismissedVersions: Record<string, string>) => ({
    autoCheck: true,
    checking: false,
    updatableCount: 1,
    dismissedVersions,
    clis: [
      {
        id: "claude",
        label: "Claude Code",
        binary: "claude",
        installed: true,
        version: "2.1.341",
        latest: "2.1.348",
        updateAvailable: true,
        state: "idle",
      },
    ],
  });

  const cleanup = installMockGlobals((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/v1/cli-updates/dismiss") && init?.method === "POST") {
      return await new Promise<Response>((resolve) => {
        resolveDismiss = resolve;
      });
    }
    return new Response(JSON.stringify(snapshot({})), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch);

  try {
    resetCLIUpdateForTest();
    await fetchCLIUpdatesOnce();
    assert.equal(getCLIUpdateState().noticeableCLIs.length, 1);

    const dismissPromise = dismissCLIUpdateNotice();
    assert.equal(getCLIUpdateState().dismissed, true);
    assert.equal(getCLIUpdateState().noticeableCLIs.length, 0);

    // Stale poll returns before POST /dismiss finishes; pill must remain hidden.
    await fetchCLIUpdatesOnce();
    assert.equal(getCLIUpdateState().dismissed, true);
    assert.equal(getCLIUpdateState().noticeableCLIs.length, 0);

    resolveDismiss!(
      new Response(JSON.stringify(snapshot({ claude: "2.1.348" })), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await dismissPromise;
    assert.equal(getCLIUpdateState().dismissed, true);
    assert.equal(getCLIUpdateState().noticeableCLIs.length, 0);
  } finally {
    resetCLIUpdateForTest();
    cleanup();
  }
});

test("cliUpdate ignores stale action snapshots after a newer snapshot arrives", async () => {
  const snap = (state: string, version = "1.0.0") => ({
    autoCheck: true,
    checking: false,
    updatableCount: state === "idle" && version === "1.0.0" ? 1 : 0,
    clis: [
      {
        id: "qa-cli",
        label: "QA CLI",
        binary: "qa-cli",
        installed: true,
        version,
        latest: "2.0.0",
        updateAvailable: state === "idle" && version === "1.0.0",
        state,
      },
    ],
  });
  let serverSnapshot = snap("idle");
  let resolveUpgrade: ((res: Response) => void) | null = null;
  let resolveCancel: ((res: Response) => void) | null = null;
  const jsonResponse = (body: unknown, status: number) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  const cleanup = installMockGlobals((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/v1/cli-updates") && (!init?.method || init.method === "GET")) {
      return jsonResponse(serverSnapshot, 200);
    }
    if (url.includes("/api/v1/cli-updates/qa-cli/upgrade") && init?.method === "POST") {
      return await new Promise<Response>((resolve) => {
        resolveUpgrade = resolve;
      });
    }
    if (url.includes("/api/v1/cli-updates/qa-cli/cancel") && init?.method === "POST") {
      return await new Promise<Response>((resolve) => {
        resolveCancel = resolve;
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch);

  try {
    resetCLIUpdateForTest();
    await fetchCLIUpdatesOnce();

    const upgradePending = upgradeOneCLI("qa-cli", true);
    serverSnapshot = snap("updating");
    await fetchCLIUpdatesOnce();
    assert.equal(getCLIUpdateState().snapshot.clis[0]?.state, "updating");

    // The delayed 202 response carries the pre-upgrade idle snapshot.
    resolveUpgrade!(jsonResponse(snap("idle"), 202));
    await upgradePending;
    assert.equal(getCLIUpdateState().snapshot.clis[0]?.state, "updating");

    const cancelPending = cancelOneCLI("qa-cli");
    serverSnapshot = snap("updating");
    await fetchCLIUpdatesOnce();
    serverSnapshot = snap("idle", "2.0.0");
    // A stale cancel response must neither overwrite the busy state nor win over
    // the settled snapshot; still-busy UI fetches the completed state once.
    resolveCancel!(jsonResponse(snap("idle", "1.0.0"), 200));
    await cancelPending;
    assert.equal(getCLIUpdateState().snapshot.clis[0]?.state, "idle");
    assert.equal(getCLIUpdateState().snapshot.clis[0]?.version, "2.0.0");
  } finally {
    resetCLIUpdateForTest();
    cleanup();
  }
});
