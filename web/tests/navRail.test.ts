import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

test("NavRail owns workspace destinations, plugin slots, and bottom Settings entry", () => {
  const railTsx = fs.readFileSync(path.join(SRC_DIR, "components/NavRail.tsx"), "utf8");
  for (const label of [
    'aria-label="对话与话题"',
    'aria-label="作品"',
    'aria-label="资源库"',
    'aria-label="用量"',
    'aria-label="数据"',
    'aria-label="定时任务"',
    'aria-label="设置"',
  ]) {
    assert.ok(railTsx.includes(label), `NavRail.tsx must render ${label}`);
  }
  assert.match(railTsx, /usePluginSlots\("sidebar_nav"\)/);
  assert.match(railTsx, /className="nav-rail-bottom"/);

  const railCss = fs.readFileSync(path.join(SRC_DIR, "components/NavRail.css"), "utf8");
  const railRule = railCss.match(/\.nav-rail\s*\{([\s\S]*?)\}/);
  assert.ok(railRule, "NavRail.css must define .nav-rail");
  assert.match(railRule[1], /\bwidth:\s*44px\b/);
  assert.match(railRule[1], /\bflex-shrink:\s*0\b/);

  const toolsRule = railCss.match(/\.nav-rail-tools\s*\{([\s\S]*?)\}/);
  assert.ok(toolsRule, "NavRail.css must define .nav-rail-tools");
  assert.match(toolsRule[1], /\boverflow-x:\s*hidden\b/);
  assert.match(toolsRule[1], /\boverflow-y:\s*auto\b/);
});

test("Sidebar stays focused on daily companion, inbox, topics, and full-width New Topic button", () => {
  const sidebarTsx = fs.readFileSync(path.join(SRC_DIR, "components/Sidebar.tsx"), "utf8");
  assert.match(sidebarTsx, /className="sb-nav"/);
  assert.match(sidebarTsx, /收件箱/);
  assert.doesNotMatch(
    sidebarTsx,
    /usePluginSlots\("sidebar_nav"\)|onOpenSettings|sb-settings-btn|sb-settings-row/,
    "Sidebar.tsx must delegate workspace tools, plugins, and Settings to NavRail",
  );
  assert.match(
    sidebarTsx,
    /\{newTopicButtonPosition === "bottom" && \(\s*<div className="sb-footer">/,
    "Sidebar.tsx must omit .sb-footer completely when New Topic sits at the top",
  );
});
