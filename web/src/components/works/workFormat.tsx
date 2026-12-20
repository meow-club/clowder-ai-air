import { Film, Music } from "lucide-react";
import type { Locale, WorkCardRef, WorkKind } from "../../lib/api";
import { tr, useI18n } from "../../lib/i18n";
import { VIEW_CACHE_KEYS } from "../../lib/viewCache";

export function getWorkKindLabel(kind: WorkKind, locale?: Locale): string {
  switch (kind) {
    case "html":
      return tr("交互页", "Interactive", locale);
    case "image":
      return tr("图片", "Image", locale);
    case "doc":
      return tr("文档", "Document", locale);
    case "media":
      return tr("音视频", "Media", locale);
    default:
      return kind;
  }
}

export function formatWorkSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatRelativeWorkTime(iso: string, locale?: Locale): string {
  if (!iso) return "";
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (diffSec < 60) return tr("刚刚", "Just now", locale);
  if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60);
    return tr(`${mins} 分钟前`, `${mins}m ago`, locale);
  }
  if (diffSec < 86400) {
    const hrs = Math.floor(diffSec / 3600);
    return tr(`${hrs} 小时前`, `${hrs}h ago`, locale);
  }
  const days = Math.floor(diffSec / 86400);
  if (days < 7) return tr(`${days} 天前`, `${days}d ago`, locale);
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function workDetailCacheKey(workId: string, hostId?: string): string {
  return `${VIEW_CACHE_KEYS.workDetailPrefix}${hostId ? hostId + ":" : ""}${workId}`;
}

export function workTextCacheKey(workId: string, version: number, hostId?: string): string {
  return `${VIEW_CACHE_KEYS.workTextPrefix}${hostId ? hostId + ":" : ""}${workId}:v${version}`;
}

export function WorkMediaIcon({ mimeType }: { mimeType?: string }) {
  return mimeType?.startsWith("video/") ? <Film size={20} /> : <Music size={20} />;
}

export function WorkRecovery({
  fallbackRef,
  onReturn,
  onFeedback,
  onRetry,
}: {
  fallbackRef?: WorkCardRef;
  onReturn?: () => void;
  onFeedback?: () => void;
  onRetry: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <>
      {fallbackRef && (
        <p>
          {fallbackRef.title} · {getWorkKindLabel(fallbackRef.kind, resolvedLocale)}
          {fallbackRef.agentName && " · " + fallbackRef.agentName} · v{fallbackRef.version}
        </p>
      )}
      {fallbackRef && (
        <p>
          {L(
            "已锁定发卡时的版本，不会自动打开最新版。",
            "This card is pinned to the original version and won’t open the latest version automatically.",
          )}
        </p>
      )}
      <div className={fallbackRef ? "approval-recovery" : undefined}>
        <button type="button" className="work-act-btn" onClick={onRetry}>
          {L("重试", "Retry")}
        </button>
        {onReturn && (
          <button
            type="button"
            className={onFeedback ? "work-act-btn is-primary" : "work-act-btn"}
            onClick={onFeedback ?? onReturn}
          >
            {onFeedback ? L("返回原卡反馈补稿", "Request a replacement") : L("返回原卡", "Back to card")}
          </button>
        )}
      </div>
    </>
  );
}
