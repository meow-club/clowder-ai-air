export type FeedbackType = "bug" | "feature" | "ux";

export interface FeedbackRecord {
  number: number;
  url: string;
  title: string;
  type: FeedbackType;
  createdAt: string;
  analysisTopicId?: string;
  analysisTopicTitle?: string;
}

export interface FeedbackStatus {
  version?: string;
  os?: string;
  ghInstalled: boolean;
  ghLoggedIn: boolean;
  records?: FeedbackRecord[];
}

export interface FeedbackSubmitRequest {
  type: FeedbackType;
  title: string;
  description: string;
  includeVersion: boolean;
  includeOS: boolean;
  analysisTopicId?: string;
  analysisTopicTitle?: string;
}

export interface FeedbackSubmitResponse {
  record: FeedbackRecord;
  historySaved: boolean;
}

export interface FeedbackDraft {
  type: FeedbackType;
  title: string;
  description: string;
  includeVersion: boolean;
  includeOS: boolean;
  analysisTopicId: string;
  analysisTopicTitle: string;
  adoptedMessageId?: string;
}

export interface FeedbackAnalysisReply {
  id: string;
  seq: number;
  senderType: string;
  status: string;
  channel?: string;
  content: string;
}

export const FEEDBACK_REPO = "meow-club/clowder-ai-air";
export const FEEDBACK_GITHUB_BASE = `https://github.com/${FEEDBACK_REPO}`;
export const FEEDBACK_ISSUE_NEW_URL = `${FEEDBACK_GITHUB_BASE}/issues/new`;
export const FEEDBACK_MAX_EXTERNAL_URL = 4096;
export const FEEDBACK_DRAFT_STORAGE_KEY = "clowder-feedback-draft-v1";

export const FEEDBACK_TYPE_OPTIONS: { value: FeedbackType; label: string }[] = [
  { value: "bug", label: "Bug" },
  { value: "feature", label: "功能建议" },
  { value: "ux", label: "体验问题" },
];

export const EMPTY_FEEDBACK_DRAFT: FeedbackDraft = {
  type: "bug",
  title: "",
  description: "",
  includeVersion: true,
  includeOS: true,
  analysisTopicId: "",
  analysisTopicTitle: "",
  adoptedMessageId: "",
};

export function feedbackTypeLabel(raw: string): string {
  switch ((raw || "").trim().toLowerCase()) {
    case "bug":
      return "Bug";
    case "feature":
      return "功能建议";
    case "ux":
      return "体验问题";
    default:
      return raw || "Bug";
  }
}

export function normalizeFeedbackType(raw: unknown): FeedbackType {
  switch (typeof raw === "string" ? raw.trim().toLowerCase() : "") {
    case "feature":
      return "feature";
    case "ux":
      return "ux";
    default:
      return "bug";
  }
}

export function feedbackVersionLabel(version?: string): string {
  return (version || "").trim() || "dev";
}

export function feedbackOSLabel(os?: string): string {
  switch ((os || "").trim().toLowerCase()) {
    case "windows":
      return "Windows";
    case "darwin":
      return "macOS";
    case "linux":
      return "Linux";
    case "":
      return "未知";
    default:
      return (os || "").trim();
  }
}

const RE_PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const RE_AUTH_HEADER = /\b(authorization)\s*:\s*[^\r\n]+/gi;
const RE_COOKIE_HEADER = /\b(set-cookie|cookie)\s*:\s*[^\r\n]+/gi;
const RE_JSON_SECRET =
  /("[^"\r\n]*(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|access[_-]?key|private[_-]?key)[^"\r\n]*"\s*:\s*)"[^"\r\n]*"/gi;
const RE_QUOTED_KV =
  /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|access[_-]?key|private[_-]?key)[A-Za-z0-9_.-]*)\s*(:=|[:=])\s*(["'])[^"'\r\n]*(["'])/gi;
const RE_BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const RE_TOKEN =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:ant-)?[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{16,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,})\b/gi;
const RE_KV_SECRET =
  /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|access[_-]?key|private[_-]?key)[A-Za-z0-9_.-]*)\s*(:=|[:=])\s*([^\s,;"'\r\n]+)/gi;

const PATH_CHAR = String.raw`[^\s"'<>|?*，。；：！？、)）\]】}》\x60,;]`;
const RE_LOCAL_PATH = new RegExp(
  String.raw`(^|[^A-Za-z0-9_./\\~-])(?:file:///|[A-Za-z]:[\\/]|\\\\|~/|/(?:Users|home|private|Volumes|tmp|var/folders|var/tmp|root|opt|etc|mnt|workspace)/)` +
    PATH_CHAR +
    String.raw`+(?:[ \t]+(?:` +
    PATH_CHAR +
    String.raw`*[\\/]` +
    PATH_CHAR +
    String.raw`*|` +
    PATH_CHAR +
    String.raw`+\.[A-Za-z0-9_-]{1,8}))?`,
  "gi",
);

/**
 * Redacts common credentials and sensitive local absolute path segments from
 * user-authored text before it is shown, saved, sent to a cat, or submitted.
 */
export function redactFeedbackText(raw: string): string {
  if (!raw) return "";
  let s = raw;
  s = s.replace(RE_PRIVATE_KEY, "[REDACTED]");
  s = s.replace(RE_AUTH_HEADER, (_m, key: string) => `${key}: [REDACTED]`);
  s = s.replace(RE_COOKIE_HEADER, (_m, key: string) => `${key}: [REDACTED]`);
  s = s.replace(RE_JSON_SECRET, (_m, prefix: string) => `${prefix}"[REDACTED]"`);
  s = s.replace(RE_QUOTED_KV, (_m, key: string, sep: string) => `${key}${sep} "[REDACTED]"`);
  s = s.replace(RE_BEARER, (_m, scheme: string) => `${scheme} [REDACTED]`);
  s = s.replace(RE_TOKEN, "[REDACTED]");
  s = s.replace(RE_KV_SECRET, (_m, key: string, sep: string) => `${key}${sep}[REDACTED]`);
  return s.replace(RE_LOCAL_PATH, "$1[本地路径]");
}

function redactedTitle(raw: string): string {
  return redactFeedbackText((raw || "").replace(/^\uFEFF/, "").trim())
    .replace(/\s+/g, " ")
    .trim();
}

function neutralizeMentions(raw: string): string {
  return raw.replace(/@/g, "＠");
}

export function buildFeedbackMarkdown(input: {
  type: FeedbackType;
  title: string;
  description: string;
  includeVersion: boolean;
  includeOS: boolean;
  version?: string;
  os?: string;
}): string {
  const title = redactedTitle(input.title);
  const description = redactFeedbackText(
    (input.description || "").replace(/^\uFEFF/, "").trim(),
  );
  const lines = [
    "### 标题",
    title,
    "",
    "### 问题类型",
    feedbackTypeLabel(input.type),
    "",
    "### 问题描述",
    description,
  ];
  if (input.includeVersion || input.includeOS) {
    lines.push("", "### 环境");
    if (input.includeVersion) {
      lines.push(`- 猫咖版本：${feedbackVersionLabel(input.version)}`);
    }
    if (input.includeOS) {
      lines.push(`- 操作系统：${feedbackOSLabel(input.os)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function buildPrefilledIssueURL(
  title: string,
  markdown: string,
): { url: string; bodyIncluded: boolean } {
  const safeTitle = redactedTitle(title);
  const safeMarkdown = redactFeedbackText(markdown);
  const base = FEEDBACK_ISSUE_NEW_URL;
  const titlePart = `title=${encodeURIComponent(safeTitle)}`;
  const full = `${base}?${titlePart}&body=${encodeURIComponent(safeMarkdown)}`;
  if (full.length <= FEEDBACK_MAX_EXTERNAL_URL) {
    return { url: full, bodyIncluded: true };
  }
  const titleOnly = `${base}?${titlePart}`;
  if (titleOnly.length <= FEEDBACK_MAX_EXTERNAL_URL) {
    return { url: titleOnly, bodyIncluded: false };
  }
  let cut = Array.from(safeTitle);
  while (
    cut.length > 0 &&
    `${base}?title=${encodeURIComponent(cut.join(""))}`.length > FEEDBACK_MAX_EXTERNAL_URL
  ) {
    cut = cut.slice(0, Math.max(1, Math.floor(cut.length * 0.75)));
  }
  return {
    url: `${base}?title=${encodeURIComponent(cut.join(""))}`,
    bodyIncluded: false,
  };
}

export function buildAnalysisTopicTitle(title: string): string {
  const safe = neutralizeMentions(redactedTitle(title));
  const cut = Array.from(safe).slice(0, 40).join("");
  return cut ? `反馈分析：${cut}` : "问题反馈分析";
}

export function buildAnalysisInstruction(input: {
  type: FeedbackType;
  title: string;
  description: string;
  includeVersion: boolean;
  includeOS: boolean;
  version?: string;
  os?: string;
  logSummary?: string;
}): string {
  const title = neutralizeMentions(redactedTitle(input.title));
  const description = neutralizeMentions(
    redactFeedbackText((input.description || "").replace(/^\uFEFF/, "").trim()),
  );
  const logs = neutralizeMentions(redactFeedbackText((input.logSummary || "").trim()));
  const lines = [
    "请先帮我分析这条猫咖问题反馈的根因，整理成结构化的复现步骤、实际/预期、根因假设、验证证据与修复建议。",
    "只做本地分析与整理，不要自行创建或提交 GitHub Issue，也不要调用 gh；等我审阅采用后，再回到「设置 → 意见反馈」手动提交。",
    "",
    "### 反馈类型",
    feedbackTypeLabel(input.type),
    "",
    "### 标题",
    title,
    "",
    "### 问题描述",
    description,
  ];
  if (input.includeVersion || input.includeOS) {
    lines.push("", "### 勾选的环境");
    if (input.includeVersion) {
      lines.push(`- 猫咖版本：${feedbackVersionLabel(input.version)}`);
    }
    if (input.includeOS) {
      lines.push(`- 操作系统：${feedbackOSLabel(input.os)}`);
    }
  }
  if (logs) {
    lines.push("", "### 最近错误/警告日志摘要（已脱敏，仅用于本地分析）", logs);
  }
  return `${lines.join("\n")}\n`;
}

export function findLatestCompleteAgentReply<T extends FeedbackAnalysisReply>(
  messages: T[],
): T | null {
  let latest: T | null = null;
  for (const msg of messages) {
    if (msg.senderType !== "agent" || msg.status !== "complete") continue;
    if (msg.channel && msg.channel !== "public") continue;
    if (!(msg.content || "").trim()) continue;
    if (!latest || msg.seq > latest.seq) latest = msg;
  }
  return latest;
}

export function appendAdoptedAnalysis(description: string, rawReply: string): string {
  const clean = redactFeedbackText(rawReply.trim());
  if (!clean) return description;
  if (description.includes(clean)) return description;
  const base = description.trimEnd();
  return base ? `${base}\n\n---\n${clean}` : clean;
}

export function validateFeedbackInput(input: { title: string; description: string }): string {
  if (!redactedTitle(input.title)) return "请填写问题标题";
  if (!redactFeedbackText((input.description || "").trim())) return "请填写问题描述";
  return "";
}

function sanitizeDraft(raw: unknown): FeedbackDraft {
  if (!raw || typeof raw !== "object") return { ...EMPTY_FEEDBACK_DRAFT };
  const obj = raw as Record<string, unknown>;
  return {
    type: normalizeFeedbackType(obj.type),
    title: redactFeedbackText(typeof obj.title === "string" ? obj.title : ""),
    description: redactFeedbackText(typeof obj.description === "string" ? obj.description : ""),
    includeVersion: typeof obj.includeVersion === "boolean" ? obj.includeVersion : true,
    includeOS: typeof obj.includeOS === "boolean" ? obj.includeOS : true,
    analysisTopicId: typeof obj.analysisTopicId === "string" ? obj.analysisTopicId : "",
    analysisTopicTitle: redactFeedbackText(
      typeof obj.analysisTopicTitle === "string" ? obj.analysisTopicTitle : "",
    ),
    adoptedMessageId:
      typeof obj.adoptedMessageId === "string" ? obj.adoptedMessageId : "",
  };
}

export function loadFeedbackDraft(): FeedbackDraft {
  if (typeof window === "undefined") return { ...EMPTY_FEEDBACK_DRAFT };
  try {
    const raw = window.localStorage.getItem(FEEDBACK_DRAFT_STORAGE_KEY);
    if (!raw) return { ...EMPTY_FEEDBACK_DRAFT };
    return sanitizeDraft(JSON.parse(raw));
  } catch {
    return { ...EMPTY_FEEDBACK_DRAFT };
  }
}

export function saveFeedbackDraft(draft: FeedbackDraft): void {
  if (typeof window === "undefined") return;
  const safe: FeedbackDraft = {
    type: normalizeFeedbackType(draft.type),
    includeVersion: Boolean(draft.includeVersion),
    includeOS: Boolean(draft.includeOS),
    title: redactFeedbackText(draft.title),
    description: redactFeedbackText(draft.description),
    analysisTopicId: String(draft.analysisTopicId || ""),
    analysisTopicTitle: redactFeedbackText(draft.analysisTopicTitle || ""),
    adoptedMessageId: String(draft.adoptedMessageId || ""),
  };
  try {
    window.localStorage.setItem(FEEDBACK_DRAFT_STORAGE_KEY, JSON.stringify(safe));
  } catch {
    // Ignore storage quota/privacy-mode errors; in-memory draft still works.
  }
}
