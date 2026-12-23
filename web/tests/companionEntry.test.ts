import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  buildCompanionSidebarStatus,
  buildCompanionSidebarTooltip,
  buildCompanionTopbarTooltip,
  formatCompanionOrganizeError,
  sanitizeCompanionReadinessReason,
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

test("formatCompanionOrganizeError sanitizes raw Go/env errors and preserves friendly errors with diagnostics", () => {
  const rawDeepSeek =
    'Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"; store DEEPSEEK_API_KEY through the credentials service, or export DEEPSEEK_API_KEY (key=sk-testsecret12345678)';

  const zh = formatCompanionOrganizeError(rawDeepSeek, undefined, false);
  assert.match(zh.message, /未配置有效凭证/);
  assert.doesNotMatch(zh.message, /DEEPSEEK_API_KEY|Internal error|turn failed|sk-testsecret/);
  assert.match(zh.diagnostic, /\[REDACTED\]/);
  assert.doesNotMatch(zh.diagnostic, /sk-testsecret12345678/);

  const en = formatCompanionOrganizeError(rawDeepSeek, undefined, true);
  assert.match(en.message, /missing valid credentials/i);
  assert.doesNotMatch(en.message, /DEEPSEEK_API_KEY|Internal error|turn failed/);

  const tlsNoise = formatCompanionOrganizeError(
    "Internal error: Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' ... error: EPIPE",
    undefined,
    false,
  );
  assert.doesNotMatch(tlsNoise.message, /登录或鉴权已失效/);

  const alreadyFriendly = formatCompanionOrganizeError(
    "主猫未配置有效凭证，请前往「设置 → 成员」配置账号或切换已就绪主猫",
    "llm-deepseek: no API key",
    false,
  );
  assert.equal(
    alreadyFriendly.message,
    "主猫未配置有效凭证，请前往「设置 → 成员」配置账号或切换已就绪主猫",
  );
  assert.equal(alreadyFriendly.diagnostic, "llm-deepseek: no API key");

  assert.equal(
    sanitizeCompanionReadinessReason("未登录 DeepSeek 桌面版账号或配置 DEEPSEEK_API_KEY", false),
    "未登录或缺少有效凭证",
  );
  assert.equal(
    sanitizeCompanionReadinessReason("未登录 DeepSeek 桌面版账号或配置 DEEPSEEK_API_KEY", true),
    "Not signed in or missing valid credentials",
  );
  assert.equal(sanitizeCompanionReadinessReason("CLI 未安装", false), "CLI 未安装");
});

test("companion unready guidance covers sidebar, topbar, panel strip, empty memories, and agent profile", () => {
  assert.equal(
    buildCompanionSidebarStatus({ mainAgentUnavailable: true, isEn: false }),
    "主猫未就绪 · 自动整理已暂停",
  );
  assert.equal(
    buildCompanionSidebarStatus({ mainAgentUnavailable: true, isEn: true }),
    "Main Cat not ready · auto-organize paused",
  );

  const statusStripSrc = fs.readFileSync(
    path.join(SRC_DIR, "components/companion/CompanionStatusStrip.tsx"),
    "utf8",
  );
  const memListSrc = fs.readFileSync(
    path.join(SRC_DIR, "components/companion/CompanionMemoriesList.tsx"),
    "utf8",
  );
  const profilePartsSrc = fs.readFileSync(
    path.join(SRC_DIR, "components/settings/AgentProfileParts.tsx"),
    "utf8",
  );
  const topbarSrc = fs.readFileSync(path.join(SRC_DIR, "components/chat/ChatTopbar.tsx"), "utf8");

  assert.match(statusStripSrc, /主猫当前未就绪，自动整理已暂停/);
  assert.match(statusStripSrc, /复制诊断信息/);
  assert.match(statusStripSrc, /<AgentAvatar\b/);
  assert.match(memListSrc, /mainAgentUnavailable/);
  assert.match(profilePartsSrc, /formatCompanionOrganizeError/);
  assert.match(profilePartsSrc, /mainAgentUnavailable/);
  assert.match(topbarSrc, /!isAgentReady\(companionMainAgent\)/);
});

test("companion daily conversation blocks web subtopic spawning across chat, lineage popover, sidebar, and actions", () => {
  const chatPaneSrc = fs.readFileSync(path.join(SRC_DIR, "components/chat/ChatPane.tsx"), "utf8");
  const workbenchSrc = fs.readFileSync(
    path.join(SRC_DIR, "components/app/TopicWorkbenchPane.tsx"),
    "utf8",
  );
  const lineageSrc = fs.readFileSync(path.join(SRC_DIR, "ui/TopicLineagePopover.tsx"), "utf8");
  const rowSrc = fs.readFileSync(path.join(SRC_DIR, "components/sidebar/SidebarTopicRows.tsx"), "utf8");
  const ctxMenuSrc = fs.readFileSync(path.join(SRC_DIR, "ui/TopicContextMenu.tsx"), "utf8");
  const actionsSrc = fs.readFileSync(path.join(SRC_DIR, "hooks/useTopicActions.ts"), "utf8");

  // ChatPane must identify companion via externalKey/topicId helper and omit onSpawnFromMessage + onSpawnSubtopic.
  assert.match(chatPaneSrc, /isCompanionDailyTopic\(topic,\s*companionSnapshot\?\.config\.topicId\)/);
  assert.match(
    chatPaneSrc,
    /onSpawnFromMessage:\s*!derived\.isCompanionTopic && props\.onSpawnSubtopic\s*\?\s*derived\.handleSpawnFromMessage\s*:\s*undefined/,
  );
  assert.match(
    chatPaneSrc,
    /onSpawnSubtopic=\{derived\.isCompanionTopic \? undefined : props\.onSpawnSubtopic\}/,
  );

  // TopicWorkbenchPane must not pass onSpawnSubtopic when the active topic is the companion daily topic.
  assert.match(workbenchSrc, /isCompanionDailyTopic\(\s*activeTopic,\s*extras\.companion\?\.config\.topicId/);
  assert.match(workbenchSrc, /onSpawnSubtopic=\{\s*isCompanionActiveTopic\s*\?\s*undefined/);

  // TopicLineagePopover must resolve spawn target through resolveLineageSpawnTarget and never pass raw parentRel?.topic.
  assert.match(lineageSrc, /resolveLineageSpawnTarget\(parentRel\)/);
  assert.doesNotMatch(lineageSrc, /onSpawn\(parentRel\?\.topic\)/);
  assert.match(lineageSrc, /!isCompanionDailyTopic\(topic\)/);

  // Sidebar row keeps subtopic spawning folded into the context menu; context menu and central spawn action guard against companion daily topic.
  assert.doesNotMatch(rowSrc, /onSpawnSubtopic/);
  assert.match(ctxMenuSrc, /!topic\.archived && !isCompanionDailyTopic\(topic\) && onSpawnSubtopic/);
  assert.match(actionsSrc, /if \(isCompanionDailyTopic\(parent\)\) return;/);
});

test("companion memory editor prevents silent over-limit loss and avoids slot wording", () => {
  const editorSrc = fs.readFileSync(
    path.join(SRC_DIR, "components/companion/CompanionMemoryEditor.tsx"),
    "utf8",
  );
  const listSrc = fs.readFileSync(
    path.join(SRC_DIR, "components/companion/CompanionMemoriesList.tsx"),
    "utf8",
  );
  const compCss = fs.readFileSync(path.join(SRC_DIR, "components/CompanionPanel.css"), "utf8");
  const builtinMcpSrc = fs.readFileSync(
    path.join(SRC_DIR, "components/library/BuiltinMcpSection.tsx"),
    "utf8",
  );

  // Over-limit guard: inline alert, danger styling, no silent truncation, and seamless save when raising maxChars.
  assert.match(editorSrc, /const isOverLimit = overBy > 0;/);
  assert.match(editorSrc, /aria-invalid=\{isOverLimit \|\| undefined\}/);
  assert.match(editorSrc, /if \(isOverLimit\) return;/);
  assert.match(editorSrc, /className="comp-field-error" role="alert"/);
  assert.match(editorSrc, /maxChars: next, content: draftContent/);
  assert.match(listSrc, /const isOver = len > mem\.maxChars;/);
  assert.match(compCss, /\.comp-char-stat\.is-over/);
  assert.match(compCss, /\.comp-prog-fill\.is-over/);
  assert.match(compCss, /\.comp-field-error/);

  // No "memory slots" or "槽位" wording in companion/memory copy.
  for (const src of [editorSrc, listSrc, builtinMcpSrc]) {
    assert.doesNotMatch(src, /槽位|memory slots/i);
  }
});
