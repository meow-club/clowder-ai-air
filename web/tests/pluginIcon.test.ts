import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const plugin = { name: "快捷用语", color: "#0F766E", iconUrl: "/icon.png" };

test("plugin icon renders an image or a colored initial when absent", async () => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  try {
    const { PluginIcon } = await vite.ssrLoadModule("/src/components/PluginsSettingsTab.tsx");
    const render = (iconUrl?: string) =>
      renderToStaticMarkup(createElement(PluginIcon, { plugin: { ...plugin, iconUrl } }));
    assert.match(render(plugin.iconUrl), /<img [^>]*src="\/icon.png"/);
    assert.match(render(), /background:#0F766E">快<\/span>/i);
  } finally {
    await vite.close();
  }
});

// Set NODE_PATH to a directory containing playwright-core and CHROME_BIN to run in Chrome.
test("broken icons retry on refresh and URL change", { skip: !process.env.CHROME_BIN || !process.env.NODE_PATH }, async (t) => {
  const { chromium } = createRequire(import.meta.url)("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  t.after(() => browser.close());
  const vite = await createServer({
    configFile: false,
    esbuild: { jsx: "automatic" },
    optimizeDeps: { include: ["react/jsx-dev-runtime"] },
    server: { host: "127.0.0.1", port: 0, hmr: false },
  });
  t.after(() => vite.close());
  await vite.listen();
  const page = await browser.newPage();
  await page.route("**/icon.png", (route) => route.abort());
  await page.route("**/probe", (route) => route.fulfill({ contentType: "text/html", body: "<main></main>" }));
  await page.goto(vite.resolvedUrls!.local[0] + "probe");
  const render = (iconUrl: string) => page.evaluate(async (record) => {
    const fixture = await import("/tests/pluginIcon.mount.tsx");
    fixture.render(record);
  }, { ...plugin, iconUrl });
  const fallback = page.locator(".plg-icon-fallback");
  await render(plugin.iconUrl);
  await fallback.waitFor();
  assert.equal(await fallback.textContent(), "快");
  await page.unroute("**/icon.png");
  await page.route("**/icon.png", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg"/>' }));
  await render(plugin.iconUrl);
  await page.waitForFunction(() => document.querySelector(".plg-icon-slot img")?.naturalWidth > 0);
  await render("/broken.png");
  await fallback.waitFor();
  await render(plugin.iconUrl);
  await page.waitForFunction(() => document.querySelector(".plg-icon-slot img")?.naturalWidth > 0);
});
