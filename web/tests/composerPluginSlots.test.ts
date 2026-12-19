import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { PluginInfo } from "../src/lib/api.ts";

const quickPhrases: PluginInfo = {
  id: "quick-phrases",
  name: "快捷用语",
  kind: "extension",
  version: "1.0.0",
  sourceType: "local",
  dir: "plugins/quick-phrases",
  hasHook: false,
  enabled: true,
  status: "active",
  uiSlots: [{ slot: "composer_toolbar", entry: "dist/index.html", title: "快捷用语" }],
};

test("composer_toolbar plugin buttons render in both draft (new topic) and chat composers", async () => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  try {
    const [{ Composer }, { syncActivePlugins }] = await Promise.all([
      vite.ssrLoadModule("/src/components/Composer.tsx"),
      vite.ssrLoadModule("/src/lib/activePlugins.ts"),
    ]);

    const renderComposer = (variant: "chat" | "draft") =>
      renderToStaticMarkup(
        createElement(Composer, {
          variant,
          draftKey: variant === "draft" ? "__new_topic__" : "topic-1",
          topicId: variant === "chat" ? "topic-1" : undefined,
          agents: [],
          onSend: async () => {},
        }),
      );

    try {
      syncActivePlugins([quickPhrases]);
      for (const variant of ["draft", "chat"] as const) {
        const html = renderComposer(variant);
        assert.match(
          html,
          /class="composer-tool-btn plugin-tool-btn"[^>]*aria-label="快捷用语"/,
          `expected composer_toolbar button in variant="${variant}"`,
        );
      }

      syncActivePlugins([{ ...quickPhrases, enabled: false, status: "disabled" }]);
      for (const variant of ["draft", "chat"] as const) {
        const html = renderComposer(variant);
        assert.doesNotMatch(
          html,
          /plugin-tool-btn/,
          `disabled plugin should not render in variant="${variant}"`,
        );
      }
    } finally {
      syncActivePlugins([]);
    }
  } finally {
    await vite.close();
  }
});
