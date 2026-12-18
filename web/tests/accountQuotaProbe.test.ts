import assert from "node:assert/strict";
import test from "node:test";
import { resetQuotaProbes, startQuotaProbes } from "../src/lib/accountQuotaProbe.ts";
import { api, type AccountsSnapshot, type AccountView } from "../src/lib/api.ts";

const now = "2026-01-01T00:00:00Z";
const account: AccountView = {
  id: "test", adapter: "codex", user: "test", alias: "test", authKind: "oauth",
  active: true, inPool: true, seenAt: now, updatedAt: now,
};
const snapshot: AccountsSnapshot = {
  adapters: [], accounts: [account], autoSwitch: {}, magpieAvailable: false, magpieImportCount: 0,
};

for (const outcome of ["success", "failure"] as const) {
  test(`quota probe releases refresh after list revalidation (${outcome})`, async (t) => {
    t.after(resetQuotaProbes);
    const request = Promise.withResolvers<Awaited<ReturnType<typeof api.refreshAccountQuota>>>();
    t.mock.method(api, "refreshAccountQuota", () => request.promise);
    const mounted = { current: true };
    let snap = snapshot;
    let busyId = "";
    const run = () => startQuotaProbes(
      snap.accounts, mounted, (next) => { snap = next; },
      (next) => { busyId = typeof next === "function" ? next(busyId) : next; },
    );

    const cleanup = run();
    assert.equal(busyId, account.id);
    // GET /accounts replaces the cached list before the quota POST settles.
    snap = structuredClone(snapshot);
    cleanup?.();
    run();
    assert.equal(busyId, account.id);

    const updated = { ...account, quota: { readAt: now, windows: [{ name: "5h", usedPercent: 37 }] } };
    if (outcome === "success") {
      request.resolve({ account: updated, snapshot: { ...snap, accounts: [updated] } });
    } else {
      request.reject(new Error("offline"));
    }
    await request.promise.catch(() => {});
    assert.equal(busyId, "");
    assert.deepEqual(snap.accounts[0], outcome === "success" ? updated : account);
  });
}
