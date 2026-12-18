import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("only content providers receive fullscreen permission, without broadening the sandbox", async () => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  try {
    const { PluginViewFrame } = await vite.ssrLoadModule("/src/components/PluginViewFrame.tsx");
    const original = globalThis.document;
    try {
      Object.assign(globalThis, { document: { documentElement: { dataset: {} } } });
      for (const mode of ["content_provider", "sidebar_nav", "composer_toolbar"]) {
        const html = renderToStaticMarkup(createElement(PluginViewFrame, {
          mode, pluginId: "genoffice", entry: "dist/index.html", title: "GenOffice",
        }));
        assert.match(html, /sandbox="allow-scripts"/);
        assert.equal(/allowfullscreen=/i.test(html), mode === "content_provider");
        assert.equal(html.includes('allow="fullscreen *"'), mode === "content_provider");
      }
    } finally {
      if (original) globalThis.document = original;
      else Reflect.deleteProperty(globalThis, "document");
    }
  } finally {
    await vite.close();
  }
});
