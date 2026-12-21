function normalizeInlineLabel(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export interface CompanionSidebarStatusInput {
  organizing?: boolean;
  working?: boolean;
  unread?: boolean;
  lastOrganizeSummary?: string | null;
  isEn: boolean;
}

export function buildCompanionSidebarStatus({
  organizing,
  working,
  unread,
  lastOrganizeSummary,
  isEn,
}: CompanionSidebarStatusInput): string {
  if (organizing) {
    return isEn ? "Organizing memories…" : "正在整理记忆…";
  }
  if (working) {
    return isEn ? "Working…" : "回复中…";
  }
  if (unread) {
    return isEn ? "Unread messages" : "有未读消息";
  }
  const cleanSummary = normalizeInlineLabel(lastOrganizeSummary ?? "");
  if (cleanSummary) {
    return cleanSummary;
  }
  return isEn ? "Chat anytime — I'll remember for you" : "平时聊聊天，我来记住你";
}

export function buildCompanionSidebarTooltip({
  displayName,
  statusText,
  isEn,
}: {
  displayName?: string | null;
  statusText?: string;
  isEn: boolean;
}): string {
  const title = isEn ? "Companion" : "伙伴";
  const cleanName = normalizeInlineLabel(displayName ?? "");
  if (!cleanName) {
    return isEn
      ? `${title}\nNo Main Cat yet · Set up a member to start`
      : `${title}\n尚未配置主猫 · 点击去配置添加成员`;
  }
  const cleanStatus =
    normalizeInlineLabel(statusText ?? "") ||
    (isEn ? "Chat anytime — I'll remember for you" : "平时聊聊天，我来记住你");
  return isEn
    ? `${title}\nMain Cat: ${cleanName} · ${cleanStatus}`
    : `${title}\n常驻主猫：${cleanName} · ${cleanStatus}`;
}

export function buildCompanionTopbarTooltip(displayName: string, isEn: boolean): string {
  const cleanName = normalizeInlineLabel(displayName) || (isEn ? "Main Cat" : "主猫");
  return isEn
    ? `Companion · ${cleanName}\nClick to switch Main Cat`
    : `伙伴 · ${cleanName}\n点击切换常驻主猫`;
}
