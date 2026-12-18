import assert from "node:assert/strict";
import test from "node:test";
import type { PluginInfo } from "../src/lib/api.ts";
import {
  findContentProvider, getActivePlugins, subscribeActivePlugins, syncActivePlugins,
} from "../src/lib/activePlugins.ts";

const office: PluginInfo = {
  id: "genoffice", name: "GenOffice", kind: "extension", version: "1.0.0",
  sourceType: "local", dir: "plugins/genoffice", hasHook: false, enabled: true, status: "active",
  contentProviders: [{ extensions: [".docx", ".pptx", ".xlsx"], entry: "dist/index.html", title: "GenOffice" }],
};

test("a mounted provider sees disable, re-enable and removal synchronously without SSE", (t) => {
  const provider = () => findContentProvider(getActivePlugins(), "报告.DOCX");
  syncActivePlugins([office]);
  let current = provider();
  const unsubscribe = subscribeActivePlugins(() => { current = provider(); });
  t.after(() => { unsubscribe(); syncActivePlugins([]); });

  assert.equal(current?.pluginId, "genoffice");
  syncActivePlugins([{ ...office, enabled: false, status: "disabled" }]);
  assert.equal(current, null);
  syncActivePlugins([office]);
  assert.equal(current?.pluginId, "genoffice");
  syncActivePlugins([]);
  assert.equal(current, null);
});
