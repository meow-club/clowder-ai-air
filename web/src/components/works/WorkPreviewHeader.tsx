import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronLeft,
  Code2,
  Download,
  ExternalLink,
  Eye,
  FolderOpen,
  Library,
  Maximize2,
  MessageSquareQuote,
  Minimize2,
  Scan,
  Trash2,
} from "lucide-react";
import { useEffect, useState, type RefObject } from "react";
import type { Agent, Work, WorkCardRef, WorkVersion } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import type { WorkDownloadState } from "../../lib/workDownload";
import { AVATAR_SIZE, AgentAvatar } from "../AgentAvatar";
import { SelectField } from "../SelectField";
import { WorkingIndicator } from "../WorkingIndicator";
import { formatRelativeWorkTime, formatWorkSize, getWorkKindLabel } from "./workFormat";

interface WorkPreviewHeaderProps {
  work: Work;
  activeVer: WorkVersion;
  versions: WorkVersion[];
  embedded?: boolean;
  windowExpanded: boolean;
  isCompactEmbedded: boolean;
  fallbackRef?: WorkCardRef;
  titleDraft: string;
  onTitleDraftChange: (next: string) => void;
  onCommitTitle: () => void;
  onSelectVersion: (version: number) => void;
  htmlMode: "preview" | "source";
  onHtmlModeChange: (mode: "preview" | "source") => void;
  isHtmlPreview: boolean;
  fitBtnRef: RefObject<HTMLButtonElement | null>;
  fitScaled: boolean;
  fitMenuOpen: boolean;
  fitButtonLabel: string;
  onToggleFitMenu: () => void;
  onBack?: () => void;
  onJumpToTopic?: (topicId: string, messageId?: string) => void;
  onQuoteWork?: (work: Work, version: WorkVersion) => void;
  allowWindowFullscreen: boolean;
  onToggleWindowExpanded: () => void;
  onExitWindowExpanded: () => void;
  canOpenDetached: boolean;
  quickBrowserAvailable: boolean;
  onOpenDetached: () => void;
  desktopApp: boolean;
  downloading: boolean;
  downloadUrl: string;
  activeDownload: WorkDownloadState | null;
  onDownloadClick: () => void;
  onRevealClick: () => void;
  onOpenLibrary?: (workId: string, version: number) => void;
  onDeleteWork: () => void;
  authorAgent?: Agent;
  authorName: string;
}

export function WorkPreviewHeader({
  work,
  activeVer,
  versions,
  embedded,
  windowExpanded,
  isCompactEmbedded,
  fallbackRef,
  titleDraft,
  onTitleDraftChange,
  onCommitTitle,
  onSelectVersion,
  htmlMode,
  onHtmlModeChange,
  isHtmlPreview,
  fitBtnRef,
  fitScaled,
  fitMenuOpen,
  fitButtonLabel,
  onToggleFitMenu,
  onBack,
  onJumpToTopic,
  onQuoteWork,
  allowWindowFullscreen,
  onToggleWindowExpanded,
  onExitWindowExpanded,
  canOpenDetached,
  quickBrowserAvailable,
  onOpenDetached,
  desktopApp,
  downloading,
  downloadUrl,
  activeDownload,
  onDownloadClick,
  onRevealClick,
  onOpenLibrary,
  onDeleteWork,
  authorAgent,
  authorName,
}: WorkPreviewHeaderProps) {
  const { L, resolvedLocale } = useI18n();
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setConfirmDelete(false);
  }, [work.id]);

  const handleDeleteClick = () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    onDeleteWork();
  };

  return (
    <>
      <header className="work-detail-head">
        {!embedded && !windowExpanded && (
          <div className="work-crumb">
            <button type="button" className="work-crumb-back" onClick={onBack}>
              <ChevronLeft size={15} />
              <span>{L("作品", "Works")}</span>
            </button>
            <span className="work-crumb-sep">/</span>
            <span className={`work-kind-badge work-kind-${work.kind}`}>
              {getWorkKindLabel(work.kind, resolvedLocale)}
            </span>
            <input
              className="work-title-input"
              value={titleDraft}
              onChange={(e) => onTitleDraftChange(e.target.value)}
              onBlur={onCommitTitle}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  (e.target as HTMLInputElement).blur();
                } else if (e.key === "Escape") {
                  onTitleDraftChange(work.title);
                  (e.target as HTMLInputElement).blur();
                }
              }}
              aria-label={L("作品标题", "Work title")}
              title={L("点击重命名作品", "Click to rename")}
            />
          </div>
        )}

        {windowExpanded && (
          <div className="work-crumb">
            <span className={`work-kind-badge work-kind-${work.kind}`}>
              {getWorkKindLabel(work.kind, resolvedLocale)}
            </span>
            <span className="work-fullscreen-title" title={work.title}>
              {work.title}
            </span>
          </div>
        )}

        <div className="work-detail-actions">
          {isCompactEmbedded && versions.length > 1 ? (
            <SelectField
              variant="filter"
              ariaLabel={L("切换版本", "Switch version")}
              value={String(activeVer.version)}
              options={versions.map((v) => ({
                value: String(v.version),
                label: `v${v.version}`,
                sub: v.note || undefined,
              }))}
              onChange={(next) => onSelectVersion(Number(next))}
            />
          ) : versions.length > 1 ? (
            <div className="seg seg-sm" role="tablist" aria-label={L("切换版本", "Switch version")}>
              {versions.map((v) => (
                <button
                  key={v.id}
                  type="button"
                  role="tab"
                  aria-selected={v.version === activeVer.version}
                  className={`seg-btn${v.version === activeVer.version ? " is-active" : ""}`}
                  onClick={() => onSelectVersion(v.version)}
                  title={v.note ? `v${v.version} · ${v.note}` : L(`版本 v${v.version}`, `Version v${v.version}`)}
                >
                  v{v.version}
                </button>
              ))}
            </div>
          ) : (
            <span className="work-ver-pill">
              {fallbackRef && L("锁定 ", "Pinned ")}v{activeVer.version}
            </span>
          )}

          {work.kind === "html" && (
            <div className="seg seg-sm" role="tablist" aria-label={L("视图模式", "View mode")}>
              <button
                type="button"
                className={`seg-btn${htmlMode === "preview" ? " is-active" : ""}`}
                onClick={() => onHtmlModeChange("preview")}
                aria-label={L("预览", "Preview")}
                title={L("交互预览", "Interactive preview")}
              >
                <Eye size={13} />
                <span>{L("预览", "Preview")}</span>
              </button>
              <button
                type="button"
                className={`seg-btn${htmlMode === "source" ? " is-active" : ""}`}
                onClick={() => onHtmlModeChange("source")}
                aria-label={L("源码", "Source")}
                title={L("查看源码", "View source")}
              >
                <Code2 size={13} />
                <span>{L("源码", "Source")}</span>
              </button>
            </div>
          )}

          {isCompactEmbedded && <span className="work-detail-actions-spacer" aria-hidden="true" />}

          {isHtmlPreview && (
            <button
              ref={fitBtnRef}
              type="button"
              className={`work-fit-btn${fitScaled ? " is-scaled" : ""}`}
              onClick={onToggleFitMenu}
              aria-haspopup="menu"
              aria-expanded={fitMenuOpen}
              aria-label={L(`预览宽度缩放：${fitButtonLabel}`, `Preview width scale: ${fitButtonLabel}`)}
              title={L("切换预览画布适配比例", "Switch preview canvas fit")}
            >
              <Scan size={13} />
              <span className="work-fit-btn-label">{fitButtonLabel}</span>
              <ChevronDown size={12} className="work-fit-btn-chev" />
            </button>
          )}

          {!embedded && !windowExpanded && work.topicId && onJumpToTopic && (
            <button
              type="button"
              className="work-act-btn"
              onClick={() => onJumpToTopic(work.topicId!, activeVer.messageId || undefined)}
              title={L("跳回生成该作品的原话题", "Jump to original topic")}
            >
              <ExternalLink size={13} />
              <span>{L("回原话题", "Source topic")}</span>
            </button>
          )}

          {onQuoteWork && (
            <button
              type="button"
              className="work-act-btn is-primary"
              aria-label={L("引用续聊", "Quote in chat")}
              onClick={() => {
                if (windowExpanded) onExitWindowExpanded();
                onQuoteWork(work, activeVer);
              }}
              title={
                embedded
                  ? L("引用到当前对话，继续讨论或提出修改要求", "Quote in current conversation to discuss or iterate")
                  : L("带着这份作品回到聊天继续讨论或迭代", "Continue discussing or iterating on this work in chat")
              }
            >
              <MessageSquareQuote size={13} />
              <span>{L("引用续聊", "Quote")}</span>
            </button>
          )}

          {allowWindowFullscreen && (
            <button
              type="button"
              className={`icon-btn${windowExpanded ? " is-active" : ""}`}
              onClick={onToggleWindowExpanded}
              title={windowExpanded ? L("退出整窗铺满（Esc）", "Exit fullscreen (Esc)") : L("铺满整个窗口预览", "Fullscreen")}
              aria-label={windowExpanded ? L("退出整窗铺满", "Exit fullscreen") : L("铺满整个窗口预览", "Fullscreen")}
              aria-pressed={windowExpanded}
            >
              {windowExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
          )}

          {!fallbackRef && canOpenDetached && (
            <button
              type="button"
              className="icon-btn"
              onClick={onOpenDetached}
              title={quickBrowserAvailable ? L("在独立窗口打开", "Open in new window") : L("在新标签页打开", "Open in new tab")}
              aria-label={quickBrowserAvailable ? L("在独立窗口打开", "Open in new window") : L("在新标签页打开", "Open in new tab")}
            >
              <ExternalLink size={14} />
            </button>
          )}

          {desktopApp ? (
            <button
              type="button"
              className="icon-btn"
              onClick={onDownloadClick}
              disabled={downloading}
              aria-busy={downloading}
              title={downloading ? L("正在保存…", "Saving…") : L(`下载 ${activeVer.fileName}`, `Download ${activeVer.fileName}`)}
              aria-label={L("下载作品", "Download work")}
            >
              {downloading ? <WorkingIndicator tone="inherit" size={14} /> : <Download size={14} />}
            </button>
          ) : (
            <a
              href={downloadUrl}
              download={activeVer.fileName}
              className="icon-btn"
              title={L(`下载 ${activeVer.fileName}`, `Download ${activeVer.fileName}`)}
              aria-label={L("下载作品", "Download work")}
            >
              <Download size={14} />
            </a>
          )}

          {onOpenLibrary && !windowExpanded && (
            <button
              type="button"
              className="icon-btn"
              title={L("在作品库查看", "View in Works")}
              aria-label={L("在作品库查看", "View in Works")}
              onClick={() => onOpenLibrary(work.id, activeVer.version)}
            >
              <Library size={15} />
            </button>
          )}

          {!embedded && !windowExpanded && (
            <button
              type="button"
              className="work-act-btn is-danger"
              onClick={handleDeleteClick}
              onBlur={() => setConfirmDelete(false)}
              title={L("删除作品及全部历史版本", "Delete work and all versions")}
            >
              <Trash2 size={13} />
              {confirmDelete && <span>{L("确认删除", "Confirm delete")}</span>}
            </button>
          )}
        </div>
      </header>

      {desktopApp && activeDownload && activeDownload.phase !== "idle" && (
        <div className="work-download-bar" role="status" aria-live="polite">
          {activeDownload.phase === "downloading" && (
            <div className="work-download-row">
              <WorkingIndicator tone="inherit" size={13} className="work-download-ico" />
              <span className="work-download-text">
                {L(`正在保存 ${activeVer.fileName}…`, `Saving ${activeVer.fileName}…`)}
              </span>
            </div>
          )}
          {activeDownload.phase === "error" && (
            <div className="work-download-row is-error">
              <AlertCircle size={13} className="work-download-ico" />
              <span className="work-download-text">
                {L(
                  `保存失败（${activeVer.fileName}）：${activeDownload.error}`,
                  `Failed to save (${activeVer.fileName}): ${activeDownload.error}`,
                )}
              </span>
              <button type="button" className="work-act-btn" onClick={onDownloadClick}>
                <span>{L("重试", "Retry")}</span>
              </button>
            </div>
          )}
          {activeDownload.phase !== "downloading" && activeDownload.saved && (
            <div className="work-download-row is-saved">
              <Check size={13} className="work-download-ico" />
              <span className="work-download-text">
                {L("已保存到", "Saved to")}{" "}
                <span className="work-download-path">{activeDownload.saved.path}</span>
              </span>
              <button
                type="button"
                className="work-act-btn"
                onClick={onRevealClick}
                disabled={activeDownload.revealBusy}
                aria-busy={activeDownload.revealBusy}
              >
                <FolderOpen size={13} />
                <span>
                  {activeDownload.revealBusy
                    ? L("正在打开…", "Opening…")
                    : activeDownload.revealError
                      ? L("重试打开", "Retry opening")
                      : L("打开所在目录", "Show in folder")}
                </span>
              </button>
              {activeDownload.revealError && (
                <span className="work-download-text is-error">
                  {L(
                    `无法打开所在目录：${activeDownload.revealError}`,
                    `Unable to open folder: ${activeDownload.revealError}`,
                  )}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {!embedded && !windowExpanded && (
        <div className="work-meta-strip">
          <div className="work-meta-left">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <AgentAvatar agent={authorAgent} size={AVATAR_SIZE.compact} />
              <span>{authorName}</span>
            </span>
            {work.projectName && (
              <>
                <span style={{ color: "var(--ink-3)" }}>·</span>
                <span>{work.projectName}</span>
              </>
            )}
            {work.topicTitle && (
              <>
                <span style={{ color: "var(--ink-3)" }}>·</span>
                <span>{L(`来自「${work.topicTitle}」`, `From “${work.topicTitle}”`)}</span>
              </>
            )}
            {activeVer.note && (
              <>
                <span style={{ color: "var(--ink-3)" }}>·</span>
                <span className="work-meta-note">{activeVer.note}</span>
              </>
            )}
          </div>
          <div className="work-meta-left">
            <span className="work-meta-mono" title={L("续版 slug", "Version slug")}>
              {work.slug}
            </span>
            <span style={{ color: "var(--ink-3)" }}>·</span>
            <span>{formatWorkSize(activeVer.sizeBytes)}</span>
            <span style={{ color: "var(--ink-3)" }}>·</span>
            <span>{formatRelativeWorkTime(activeVer.createdAt, resolvedLocale)}</span>
          </div>
        </div>
      )}
    </>
  );
}
