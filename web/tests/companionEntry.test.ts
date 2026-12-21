import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  buildCompanionSidebarStatus,
  buildCompanionSidebarTooltip,
  buildCompanionTopbarTooltip,
} from "../src/lib/companionDisplay.ts";
import { parseTooltipContent } from "../src/lib/tooltip.ts";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

test("companion sidebar tooltip keeps Companion/伙伴 on first line regardless of member name length", () => {
  const longName = "DeepSeek RD opencode — Ultra Long Engineering Agent Name";

  const zhRaw = buildCompanionSidebarTooltip({
    displayName: longName,
    statusText: buildCompanionSidebarStatus({ unread: true, isEn: false }),
    isEn: false,
  });
  assert.deepEqual(parseTooltipContent(zhRaw), {
    main: "伙伴",
    sub: `常驻主猫：${longName} · 有未读消息`,
  });

  const enRaw = buildCompanionSidebarTooltip({
    displayName: longName,
    statusText: buildCompanionSidebarStatus({ organizing: true, isEn: true }),
    isEn: true,
  });
  assert.deepEqual(parseTooltipContent(enRaw), {
    main: "Companion",
    sub: `Main Cat: ${longName} · Organizing memories…`,
  });
});

test("companion sidebar status reflects dynamic warm subtitle priority without follow-up counts", () => {
  assert.equal(
    buildCompanionSidebarStatus({ organizing: true, working: true, unread: true, isEn: false }),
    "正在整理记忆…",
  );
  assert.equal(
    buildCompanionSidebarStatus({ working: true, unread: true, isEn: true }),
    "Working…",
  );
  assert.equal(
    buildCompanionSidebarStatus({ unread: true, lastOrganizeSummary: "扫描 2 个话题", isEn: false }),
    "有未读消息",
  );
  assert.equal(
    buildCompanionSidebarStatus({
      lastOrganizeSummary: "扫描 2 个话题 · 更新 1 条记忆",
      isEn: false,
    }),
    "扫描 2 个话题 · 更新 1 条记忆",
  );
  assert.equal(
    buildCompanionSidebarStatus({ lastOrganizeSummary: "   ", isEn: false }),
    "平时聊聊天，我来记住你",
  );
  assert.equal(
    buildCompanionSidebarStatus({ isEn: true }),
    "Chat anytime — I'll remember for you",
  );
});

test("companion sidebar tooltip handles empty member setup state and multiline names", () => {
  const zhEmpty = buildCompanionSidebarTooltip({ displayName: null, isEn: false });
  assert.deepEqual(parseTooltipContent(zhEmpty), {
    main: "伙伴",
    sub: "尚未配置主猫 · 点击去配置添加成员",
  });

  const enEmpty = buildCompanionSidebarTooltip({ displayName: "", isEn: true });
  assert.deepEqual(parseTooltipContent(enEmpty), {
    main: "Companion",
    sub: "No Main Cat yet · Set up a member to start",
  });

  const weirdName = buildCompanionSidebarTooltip({
    displayName: "DeepSeek\nRD\t opencode",
    statusText: buildCompanionSidebarStatus({ working: true, isEn: false }),
    isEn: false,
  });
  assert.deepEqual(parseTooltipContent(weirdName), {
    main: "伙伴",
    sub: "常驻主猫：DeepSeek RD opencode · 回复中…",
  });
});

test("companion topbar tooltip shows partner + main cat on first line and switch hint on second line", () => {
  assert.deepEqual(
    parseTooltipContent(buildCompanionTopbarTooltip("DeepSeek RD opencode", false)),
    {
      main: "伙伴 · DeepSeek RD opencode",
      sub: "点击切换常驻主猫",
    },
  );
  assert.deepEqual(
    parseTooltipContent(buildCompanionTopbarTooltip("DeepSeek RD opencode", true)),
    {
      main: "Companion · DeepSeek RD opencode",
      sub: "Click to switch Main Cat",
    },
  );
});

test("Sidebar and ChatTopbar implement Plan A borderless partner card and unified topbar trigger", () => {
  const sidebarSrc = fs.readFileSync(path.join(SRC_DIR, "components/Sidebar.tsx"), "utf8");
  const topbarSrc = fs.readFileSync(path.join(SRC_DIR, "components/chat/ChatTopbar.tsx"), "utf8");
  const sidebarCss = fs.readFileSync(path.join(SRC_DIR, "components/Sidebar.css"), "utf8");
  const compCss = fs.readFileSync(path.join(SRC_DIR, "components/CompanionPanel.css"), "utf8");

  // Sidebar uses Plan A floating partner card without Sun icon, with 30px live avatar (no harness corner overlap)
  // and keeps empty-state setup CTA visible when no agent exists.
  assert.match(sidebarSrc, /className=\{`sb-partner-card/);
  assert.doesNotMatch(sidebarSrc, /<Sun\b/);
  assert.match(
    sidebarSrc,
    /<AgentAvatar[\s\S]*?agent=\{companionMainAgent\}[\s\S]*?size=\{AVATAR_SIZE\.list\}[\s\S]*?showHarnessCorner=\{false\}/,
  );
  assert.doesNotMatch(sidebarSrc, /onOpenCompanion\s*&&\s*companionMainAgent\s*&&/);
  assert.doesNotMatch(sidebarSrc, /sb-companion-badge/);
  assert.match(sidebarSrc, /sb-companion-setup-btn/);
  assert.match(sidebarSrc, /onOpenMemberSettings\(\)/);

  // Partner card CSS must stay borderless (zero border / border-left / 1px outline ring) and omit loop count badges.
  const cardBlocks = sidebarCss.match(/\.sb-partner-card(?::hover|\.is-selected)?\s*\{[^}]*\}/g) ?? [];
  assert.ok(cardBlocks.length >= 3, "expected default, hover, and selected .sb-partner-card rules");
  for (const block of cardBlocks) {
    assert.doesNotMatch(block, /\bborder(?:-left|-color)?\s*:/, `border forbidden on ${block}`);
    assert.doesNotMatch(block, /0 0 0 1px/, `1px outline ring forbidden on ${block}`);
  }
  assert.doesNotMatch(sidebarCss, /\.sb-companion-badge/);

  // ChatTopbar consolidates into a single compact trigger with 20px control avatar, truncated name, and setup CTA.
  assert.doesNotMatch(topbarSrc, /isCompanionTopic\s*&&\s*companionMainAgent\s*\?/);
  assert.match(topbarSrc, /<AgentAvatar agent=\{companionMainAgent\} size=\{AVATAR_SIZE\.control\} \/>/);
  assert.match(topbarSrc, /comp-topbar-catname/);
  assert.match(topbarSrc, /comp-maincat-setup-btn/);
  assert.match(compCss, /\.comp-topbar-catname\s*\{[\s\S]*text-overflow:\s*ellipsis/);
});
