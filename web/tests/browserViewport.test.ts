import assert from "node:assert/strict";
import test from "node:test";
import { overlapsBrowser } from "../src/lib/browserViewport.ts";
import { registerEmbeddedBrowser, tryQuickBrowser } from "../src/lib/openRouter.ts";
import { setDesktopBridgeForTest } from "../src/lib/desktopBridge.ts";

test("only a non-empty intersection covers a web page", () => {
  const page = { left: 600, top: 80, right: 1000, bottom: 700 };
  assert.equal(overlapsBrowser(page, { ...page, left: 0, right: 600 }), false);
  assert.equal(overlapsBrowser(page, { ...page, top: 0, bottom: 80 }), false);
  assert.equal(overlapsBrowser(page, { ...page, left: 100, right: 601 }), true);
  assert.equal(overlapsBrowser(page, { ...page, left: 700, right: 700 }), false);
});

test("embedded routing validates links and delegates external fallback without a topic", async t => {
  setDesktopBridgeForTest({ bridgeUrl: "http://localhost:1234", token: "test", platform: "windows",
    canOpenSettings: false, supportsQuickBrowser: true, supportsEmbeddedBrowser: true });
  t.after(() => setDesktopBridgeForTest(null));
  let opened = "";
  const off = registerEmbeddedBrowser(url => { opened = url; return true; });
  t.after(off);
  assert.equal(await tryQuickBrowser("javascript:alert(1)"), false);
  assert.equal(opened, "");
  assert.equal(await tryQuickBrowser("https://example.org/"), true);
  assert.equal(opened, "https://example.org/");
  off();
  assert.equal(await tryQuickBrowser("https://example.org/"), false);
});
