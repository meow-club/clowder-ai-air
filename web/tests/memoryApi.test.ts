import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, api } from "../src/lib/api.ts";

interface RecordedCall {
  url: string;
  method: string;
  body: unknown;
}

function installFetchRecorder(responseBody: unknown = { ok: true }) {
  const calls: RecordedCall[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown;
    if (typeof init?.body === "string" && init.body.length > 0) {
      body = JSON.parse(init.body);
    }
    calls.push({ url, method, body });
    return new Response(JSON.stringify(responseBody), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

test("memory API methods use /api/v1/memory contract routes and payloads", async () => {
  const recorder = installFetchRecorder();
  try {
    await api.getMemoryStatus();
    const cfg = {
      enabled: true,
      providerBindingID: "provkey:p1:k1",
      model: "custom-model",
      hourlyTokens: 10000,
      dailyTokens: 50000,
    };
    await api.updateMemoryConfig(cfg);
    await api.enableMemoryMCP();
    await api.uninstallMemoryMCP();
    await api.listMemoryItems();
    await api.listMemoryItems("  foo bar  ");
    await api.updateMemoryItem("id/with space", { text: "updated text", kind: "rule" });
    await api.deleteMemoryItem("item-1");
    await api.listMemoryDreams();
    await api.rollbackMemoryDream("dream-1");
    await api.setMemoryAccess({ projectId: "proj-1", agentId: "", revoked: true });
    await api.setMemoryAccess({ projectId: "", agentId: "agent-1", revoked: false });

    assert.deepEqual(
      recorder.calls.map((call) => `${call.method} ${call.url}`),
      [
        "GET /api/v1/memory/status",
        "PUT /api/v1/memory/config",
        "POST /api/v1/memory/enable-mcp",
        "POST /api/v1/memory/uninstall",
        "GET /api/v1/memory/items",
        "GET /api/v1/memory/items?q=foo%20bar",
        "PUT /api/v1/memory/items/id%2Fwith%20space",
        "DELETE /api/v1/memory/items/item-1",
        "GET /api/v1/memory/dreams",
        "POST /api/v1/memory/dreams/dream-1/rollback",
        "POST /api/v1/memory/access",
        "POST /api/v1/memory/access",
      ],
    );
    assert.deepEqual(recorder.calls[1].body, cfg);
    assert.deepEqual(recorder.calls[6].body, { text: "updated text", kind: "rule" });
    assert.deepEqual(recorder.calls[10].body, {
      projectId: "proj-1",
      agentId: "",
      revoked: true,
    });
    assert.deepEqual(recorder.calls[11].body, {
      projectId: "",
      agentId: "agent-1",
      revoked: false,
    });
  } finally {
    recorder.restore();
  }
});

test("memory API surfaces non-2xx {error:string} as ApiError message", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: "memory.db is locked" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  try {
    await assert.rejects(
      () => api.getMemoryStatus(),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 500);
        assert.equal(err.message, "memory.db is locked");
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
