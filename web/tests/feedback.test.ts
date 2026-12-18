import assert from "node:assert/strict";
import test from "node:test";
import {
  appendAdoptedAnalysis,
  buildAnalysisInstruction,
  buildAnalysisTopicTitle,
  buildFeedbackMarkdown,
  buildPrefilledIssueURL,
  FEEDBACK_DRAFT_STORAGE_KEY,
  feedbackOSLabel,
  findLatestCompleteAgentReply,
  loadFeedbackDraft,
  redactFeedbackText,
  saveFeedbackDraft,
  validateFeedbackInput,
} from "../src/lib/feedback.ts";

test("feedback redaction removes common secrets and local absolute paths without touching public URLs", () => {
  const raw = [
    "Bearer abcdef1234567890",
    "Authorization: Bearer auth-secret-123456",
    "ghp_FAKESECRETCLI123456789012345678901234567890",
    "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz",
    "sk-proj-SECRET1234567890ABCDE",
    `{"apiKey":"secret-key-value","token":"plain-token","password":"p@ss"}`,
    "token=plain-token-value",
    `api_key="fake-value-12345"`,
    `token='my private value'`,
    `api_key: "colon-secret-value"`,
    `token := "assign secret value"`,
    String.raw`C:\Users\张三\我的 项目\secret.txt`,
    String.raw`D:\demo\workspace\sample\app.db`,
    "/Users/alice/private/file.txt",
    "打开 C:\\我的 项目\\app 后崩溃",
    "打开 C:\\Users\\张三\\我的 项目 后崩溃",
    String.raw`路径 C:\Users\alice\app.log then normal prose 仍保留`,
    String.raw`路径 C:\Users\alice\app 后点击崩溃仍保留`,
    "路径 C:\\Users\\alice\\app.log\n下一行描述保持完整",
    "参考 https://github.com/meow-club/clowder-ai-air/issues/19",
  ].join("\n");

  const redacted = redactFeedbackText(raw);
  for (const secret of [
    "abcdef1234567890",
    "auth-secret-123456",
    "FAKESECRETCLI",
    "github_pat_",
    "sk-proj-SECRET",
    "secret-key-value",
    "plain-token",
    "p@ss",
    "fake-value-12345",
    "my private value",
    "colon-secret-value",
    "assign secret value",
    String.raw`C:\Users\张三`,
    "我的 项目",
    "D:\\demo",
    "/Users/alice/private",
  ]) {
    assert.equal(redacted.includes(secret), false, `leaked ${secret}:\n${redacted}`);
  }
  assert.ok(redacted.includes("[REDACTED]"));
  assert.ok(redacted.includes("[本地路径]"));
  assert.ok(redacted.includes("后崩溃"));
  assert.ok(redacted.includes("then normal prose 仍保留"));
  assert.ok(redacted.includes("后点击崩溃仍保留"));
  assert.ok(redacted.includes("下一行描述保持完整"));
  assert.ok(redacted.includes("https://github.com/meow-club/clowder-ai-air/issues/19"));
});

test("feedback markdown respects environment toggles and never includes browser UA", () => {
  const base = {
    type: "bug" as const,
    title: "打开 E:\\我的 项目\\app 失败 Bearer title-secret-123456",
    description: "使用 ghp_DESCSECRET123456789012345678901234567890 后崩溃",
    version: "v2.0.20",
    os: "windows",
  };
  const both = buildFeedbackMarkdown({ ...base, includeVersion: true, includeOS: true });
  assert.ok(both.includes("### 标题"));
  assert.ok(both.includes("Bug"));
  assert.ok(both.includes("v2.0.20"));
  assert.ok(both.includes(feedbackOSLabel("windows")));
  assert.ok(both.includes("[REDACTED]"));
  assert.ok(both.includes("[本地路径]"));
  assert.equal(both.includes("title-secret"), false);
  assert.equal(both.includes("DESCSECRET"), false);
  assert.equal(/User-Agent|Mozilla\/|Chrome\//i.test(both), false);

  const versionOnly = buildFeedbackMarkdown({ ...base, includeVersion: true, includeOS: false });
  assert.ok(versionOnly.includes("### 环境"));
  assert.ok(versionOnly.includes("v2.0.20"));
  assert.equal(versionOnly.includes("操作系统"), false);
  assert.equal(versionOnly.includes("Windows"), false);

  const none = buildFeedbackMarkdown({ ...base, includeVersion: false, includeOS: false });
  assert.equal(none.includes("### 环境"), false);
  assert.equal(none.includes("v2.0.20"), false);
  assert.equal(none.includes("Windows"), false);
});

test("prefilled GitHub URL encodes safely and keeps title when body exceeds the 4096 link limit", () => {
  const short = buildPrefilledIssueURL(
    "崩溃 & 复现?",
    buildFeedbackMarkdown({
      type: "ux",
      title: "崩溃 & 复现?",
      description: "步骤 1 #hash & Bearer url-secret-123456",
      includeVersion: true,
      includeOS: true,
      version: "v2.0.20",
      os: "darwin",
    }),
  );
  assert.equal(short.bodyIncluded, true);
  assert.ok(short.url.startsWith("https://github.com/meow-club/clowder-ai-air/issues/new?title="));
  assert.ok(short.url.length <= 4096);
  const parsed = new URL(short.url);
  assert.equal(parsed.searchParams.get("title"), "崩溃 & 复现?");
  const body = parsed.searchParams.get("body") ?? "";
  assert.ok(body.includes("体验问题"));
  assert.ok(body.includes("macOS"));
  assert.ok(body.includes("[REDACTED]"));
  assert.equal(body.includes("url-secret-123456"), false);

  const longDescription = "这是一段很长的复现描述，包含很多步骤。".repeat(220);
  const longMarkdown = buildFeedbackMarkdown({
    type: "bug",
    title: "长文反馈标题",
    description: longDescription,
    includeVersion: true,
    includeOS: false,
    version: "v2.0.20",
    os: "windows",
  });
  const fallback = buildPrefilledIssueURL("长文反馈标题", longMarkdown);
  assert.equal(fallback.bodyIncluded, false);
  assert.ok(fallback.url.length <= 4096);
  const fallbackURL = new URL(fallback.url);
  assert.equal(fallbackURL.searchParams.get("title"), "长文反馈标题");
  assert.equal(fallbackURL.searchParams.has("body"), false);
});

test("analysis instruction includes redacted title/description/env/logs and neutralizes mentions", () => {
  const prompt = buildAnalysisInstruction({
    type: "feature",
    title: "希望 @other-cat 支持快捷键 ghp_TITLESECRET12345678901234567890",
    description: "参考 C:\\Users\\张三\\我的 项目\\notes.txt 与 @other-cat，Bearer desc-secret-123456",
    includeVersion: true,
    includeOS: true,
    version: "v2.0.20",
    os: "linux",
    logSummary:
      "2026-12-18 11:31:00.000 WRN [http] @other-cat token=ghp_LOGSECRET12345678901234567890 path=/Users/alice/private/x",
  });
  assert.ok(prompt.includes("不要自行创建或提交 GitHub Issue"));
  assert.ok(prompt.includes("功能建议"));
  assert.ok(prompt.includes("v2.0.20"));
  assert.ok(prompt.includes("Linux"));
  assert.ok(prompt.includes("[本地路径]"));
  assert.ok(prompt.includes("[REDACTED]"));
  assert.ok(prompt.includes("2026-12-18 11:31:00.000 WRN [http]"));
  assert.equal(prompt.includes("TITLESECRET"), false);
  assert.equal(prompt.includes("desc-secret"), false);
  assert.equal(prompt.includes("LOGSECRET"), false);
  assert.equal(prompt.includes("/Users/alice"), false);
  assert.equal(prompt.includes("@other-cat"), false);
  assert.ok(prompt.includes("＠other-cat"));

  const noEnv = buildAnalysisInstruction({
    type: "bug",
    title: "标题",
    description: "描述",
    includeVersion: false,
    includeOS: false,
    version: "v2.0.20",
    os: "windows",
  });
  assert.equal(noEnv.includes("### 勾选的环境"), false);
  assert.equal(noEnv.includes("v2.0.20"), false);
  assert.equal(noEnv.includes("Windows"), false);

  const topicTitle = buildAnalysisTopicTitle("崩溃 @other-cat C:\\Users\\alice\\file.txt");
  assert.ok(topicTitle.startsWith("反馈分析："));
  assert.equal(topicTitle.includes("@"), false);
  assert.equal(topicTitle.includes("C:\\Users"), false);
});

test("feedback draft persists across store calls and redacts saved secrets", () => {
  const store = new Map<string, string>();
  const fakeLocalStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { localStorage: fakeLocalStorage };
  try {
    saveFeedbackDraft({
      type: "feature",
      title: "保留 Bearer draft-secret-123456",
      description: "描述 token='draft private value' C:\\Users\\alice\\private\\file.txt",
      includeVersion: false,
      includeOS: true,
      analysisTopicId: "topic-1",
      analysisTopicTitle: "分析 ghp_TOPICSECRET12345678901234567890",
      adoptedMessageId: "msg-9",
    });
    const savedRaw = store.get(FEEDBACK_DRAFT_STORAGE_KEY) ?? "";
    assert.ok(savedRaw.includes("[REDACTED]"));
    assert.equal(savedRaw.includes("draft-secret"), false);
    assert.equal(savedRaw.includes("draft private value"), false);
    assert.equal(savedRaw.includes("TOPICSECRET"), false);
    const loaded = loadFeedbackDraft();
    assert.equal(loaded.type, "feature");
    assert.equal(loaded.includeVersion, false);
    assert.equal(loaded.includeOS, true);
    assert.equal(loaded.analysisTopicId, "topic-1");
    assert.equal(loaded.adoptedMessageId, "msg-9");
    assert.ok(loaded.description.includes("[本地路径]"));
  } finally {
    if (previous === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = previous;
    }
  }
});

test("feedback validation requires redacted title and description", () => {
  assert.equal(validateFeedbackInput({ title: "  ", description: "说明" }), "请填写问题标题");
  assert.equal(validateFeedbackInput({ title: "标题", description: "  " }), "请填写问题描述");
  assert.equal(validateFeedbackInput({ title: "标题", description: "说明" }), "");
});

test("analysis reply selection picks the latest completed public agent reply and adoption avoids duplicates", () => {
  const messages = [
    { id: "m1", seq: 1, senderType: "agent", status: "complete", channel: "public", content: "旧回复" },
    { id: "m2", seq: 2, senderType: "agent", status: "streaming", channel: "public", content: "未完成" },
    { id: "m3", seq: 3, senderType: "user", status: "complete", channel: "public", content: "用户" },
    { id: "m4", seq: 4, senderType: "agent", status: "error", channel: "public", content: "错误" },
    {
      id: "m5",
      seq: 5,
      senderType: "agent",
      status: "complete",
      channel: "public",
      content: "最新结论 ghp_REPLYSECRET12345678901234567890 位于 C:\\Users\\alice\\note.txt",
    },
    { id: "m6", seq: 6, senderType: "agent", status: "complete", channel: "dm", content: "私聊" },
  ];
  const latest = findLatestCompleteAgentReply(messages);
  assert.equal(latest?.id, "m5");
  const adopted = appendAdoptedAnalysis("原始描述", latest!.content);
  assert.ok(adopted.includes("原始描述"));
  assert.ok(adopted.includes("[REDACTED]"));
  assert.ok(adopted.includes("[本地路径]"));
  assert.equal(adopted.includes("REPLYSECRET"), false);
  assert.equal(appendAdoptedAnalysis(adopted, latest!.content), adopted);
});
