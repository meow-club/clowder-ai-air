import { ChevronLeft, FileText, Music } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  workHTMLPreviewUrl,
  workVersionRawUrl,
  type Agent,
  type Work,
  type WorkCardRef,
  type WorkVersion,
} from "../lib/api";
import { isDesktopApp } from "../lib/desktopBridge";
import { useI18n } from "../lib/i18n";
import {
  openExternalLink,
  openQuickBrowserLink,
  supportsDesktopQuickBrowser,
} from "../lib/openRouter";
import { workDownloadKey } from "../lib/workDownload";
import { isOfficeDocument } from "../lib/workFileKind";
import { resolveWorkOpenExternalUrl } from "../lib/workPreviewFit";
import { ImageLightbox } from "./markdown/FilePreviewModal";
import { MarkdownContent } from "./markdown/MarkdownContent";
import { PluginViewFrame } from "./PluginViewFrame";
import { useWorkPreviewData } from "./works/useWorkPreviewData";
import { useWorkPreviewFit } from "./works/useWorkPreviewFit";
import { WorkFitHintBar, WorkFitMenu } from "./works/WorkFitControls";
import {
  formatRelativeWorkTime,
  formatWorkSize,
  getWorkKindLabel,
  WorkMediaIcon,
  WorkRecovery,
} from "./works/workFormat";
import { WorkPreviewHeader } from "./works/WorkPreviewHeader";

export {
  formatRelativeWorkTime,
  formatWorkSize,
  getWorkKindLabel,
  WorkMediaIcon,
  WorkRecovery,
};

interface WorkPreviewSurfaceProps {
  workId: string;
  initialWork?: Work | null;
  initialVersion?: number | null;
  agents: Agent[];
  embedded?: boolean;
  onOpenPreviewPlugins?: (fileName: string) => void;
  onWorkResolved?: (work: Work, version: number) => void;
  onOpenLibrary?: (workId: string, version: number) => void;
  onVersionChange?: (version: number) => void;
  onBack?: () => void;
  onJumpToTopic?: (topicId: string, messageId?: string) => void;
  hostId?: string;
  allowWindowFullscreen?: boolean;
  fallbackRef?: WorkCardRef;
  onReturn?: () => void;
  onFeedback?: () => void;
  onQuoteWork?: (work: Work, version: WorkVersion) => void;
  onWorkUpdated?: (work: Work) => void;
  onWorkDeleted?: (workId: string) => void;
  onOpenWork?: (workId: string, version?: number) => void;
}

export function WorkPreviewSurface({
  workId,
  initialWork = null,
  initialVersion,
  hostId,
  fallbackRef,
  onReturn,
  onFeedback,
  allowWindowFullscreen = true,
  agents,
  embedded,
  onOpenPreviewPlugins,
  onWorkResolved,
  onOpenLibrary,
  onVersionChange,
  onBack,
  onJumpToTopic,
  onQuoteWork,
  onWorkUpdated,
  onWorkDeleted,
  onOpenWork,
}: WorkPreviewSurfaceProps) {
  const { L } = useI18n();
  const [htmlMode, setHtmlMode] = useState<"preview" | "source">("preview");
  const [imageZoomOpen, setImageZoomOpen] = useState(false);

  const resetKey = `${initialVersion ?? ""}:${hostId ?? ""}:${fallbackRef?.workId ?? ""}:${fallbackRef?.version ?? ""}`;

  useEffect(() => {
    setHtmlMode("preview");
    setImageZoomOpen(false);
  }, [workId, resetKey]);

  const data = useWorkPreviewData({
    workId,
    initialWork,
    initialVersion,
    hostId,
    fallbackRef,
    htmlMode,
    onWorkResolved,
    onWorkUpdated,
    onWorkDeleted,
  });

  const fit = useWorkPreviewFit({
    workId,
    workKind: data.work?.kind,
    activeWorkId: data.work?.id,
    activeVersion: data.activeVer?.version,
    htmlMode,
    shouldProbeHtml: data.shouldProbeHtml,
    textContent: data.textContent,
    resetKey: `${resetKey}:${data.retry}`,
  });

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const { work, activeVer, versions, media, docKind, provider, shouldProbeHtml, textContent, textLoading } = data;

  if (data.error || !work || !activeVer || media.loading || media.failed) {
    const pending = !data.error && (media.loading || (data.loading && !activeVer));
    return (
      <section className="work-detail">
        {onBack && (
          <header className="work-detail-head">
            <button type="button" className="work-crumb-back" onClick={onBack}>
              <ChevronLeft size={15} />
              {L("作品", "Works")}
            </button>
          </header>
        )}
        <div className="works-empty" role="status">
          {pending ? (
            <p>{L("正在加载作品…", "Loading work…")}</p>
          ) : (
            <>
              <h3>{L("无法打开作品", "Unable to open work")}</h3>
              <p>
                {(fallbackRef && data.error && /not found/i.test(data.error) ? null : data.error) ||
                  (media.failed
                    ? L("文件加载失败", "Failed to load file")
                    : L("作品不存在或已被删除", "This work does not exist or has been deleted"))}
              </p>
              <WorkRecovery
                fallbackRef={fallbackRef}
                onReturn={onReturn}
                onFeedback={onFeedback}
                onRetry={data.triggerRetry}
              />
            </>
          )}
        </div>
      </section>
    );
  }

  const rawUrl = media.resolvedUrl;
  const externalPreviewUrl = resolveWorkOpenExternalUrl(
    work.kind === "html" ? workHTMLPreviewUrl(work.id, activeVer.version) : rawUrl,
  );
  const canOpenDetached = Boolean(externalPreviewUrl && !rawUrl.startsWith("blob:"));
  const quickBrowserAvailable = supportsDesktopQuickBrowser();
  const handleOpenDetached = () => {
    if (!externalPreviewUrl) return;
    if (quickBrowserAvailable) {
      void openQuickBrowserLink(externalPreviewUrl);
      return;
    }
    void openExternalLink(externalPreviewUrl);
  };
  const downloadUrl = rawUrl.startsWith("blob:")
    ? rawUrl
    : workVersionRawUrl(work.id, activeVer.version, true);
  const downloadKey = workDownloadKey(work.id, activeVer.version);
  const activeDownload = data.downloadState?.key === downloadKey ? data.downloadState : null;
  const desktopApp = isDesktopApp();
  const downloading = activeDownload?.phase === "downloading";

  const authorAgent = activeVer.agentId
    ? agentMap.get(activeVer.agentId)
    : work.agentId
      ? agentMap.get(work.agentId)
      : undefined;
  const authorName =
    authorAgent?.displayName || activeVer.agentName || work.agentName || L("成员", "Member");
  const isVideo = activeVer.mimeType.startsWith("video/");
  const isHtmlPreview = work.kind === "html" && htmlMode === "preview";
  const isCompactEmbedded = Boolean(embedded && !fit.windowExpanded);

  const fitButtonLabel =
    fit.htmlFit.scaled && fit.fitMode === "auto"
      ? L(`适配 ${Math.round(fit.htmlFit.scale * 100)}%`, `Fit ${Math.round(fit.htmlFit.scale * 100)}%`)
      : fit.htmlFit.label;

  const surfaceClassName = fit.windowExpanded
    ? "work-detail is-window-fullscreen"
    : embedded
      ? "work-detail is-embedded"
      : "work-detail";

  const surfaceNode = (
    <section
      className={surfaceClassName}
      style={fit.windowExpanded ? { top: fit.desktopTopInset } : undefined}
      role={fit.windowExpanded ? "dialog" : undefined}
      aria-label={fit.windowExpanded ? L(`${work.title} · 整窗预览`, `${work.title} · Fullscreen`) : undefined}
    >
      <WorkPreviewHeader
        work={work}
        activeVer={activeVer}
        versions={versions}
        embedded={embedded}
        windowExpanded={fit.windowExpanded}
        isCompactEmbedded={isCompactEmbedded}
        fallbackRef={fallbackRef}
        titleDraft={data.titleDraft}
        onTitleDraftChange={data.setTitleDraft}
        onCommitTitle={() => void data.commitTitle()}
        onSelectVersion={(version) => {
          data.setSelectedVersion(version);
          onVersionChange?.(version);
        }}
        htmlMode={htmlMode}
        onHtmlModeChange={setHtmlMode}
        isHtmlPreview={isHtmlPreview}
        fitBtnRef={fit.fitBtnRef}
        fitScaled={fit.htmlFit.scaled}
        fitMenuOpen={fit.fitMenuOpen}
        fitButtonLabel={fitButtonLabel}
        onToggleFitMenu={() => fit.setFitMenuOpen((v) => !v)}
        onBack={onBack}
        onJumpToTopic={onJumpToTopic}
        onQuoteWork={onQuoteWork}
        allowWindowFullscreen={allowWindowFullscreen}
        onToggleWindowExpanded={fit.toggleWindowExpanded}
        onExitWindowExpanded={() => fit.setWindowExpanded(false)}
        canOpenDetached={canOpenDetached}
        quickBrowserAvailable={quickBrowserAvailable}
        onOpenDetached={handleOpenDetached}
        desktopApp={desktopApp}
        downloading={downloading}
        downloadUrl={downloadUrl}
        activeDownload={activeDownload}
        onDownloadClick={data.handleDownloadClick}
        onRevealClick={data.handleRevealClick}
        onOpenLibrary={onOpenLibrary}
        onDeleteWork={() => void data.deleteCurrentWork()}
        authorAgent={authorAgent}
        authorName={authorName}
      />

      <div className="work-detail-stage-wrap">
        <div
          ref={fit.stageRef}
          className={`work-detail-stage${isHtmlPreview && fit.htmlFit.scaled ? " is-fit-canvas" : ""}`}
        >
          {isHtmlPreview &&
            (shouldProbeHtml && textLoading && textContent === null ? (
              <div className="works-empty" role="status">
                <p>{L("正在加载作品…", "Loading work…")}</p>
              </div>
            ) : (
              <div
                className={
                  fit.htmlFit.scaled && fit.htmlFit.scaledWidth && fit.htmlFit.scaledHeight
                    ? "work-fit-frame-wrap"
                    : "work-fit-frame-plain"
                }
                style={
                  fit.htmlFit.scaled && fit.htmlFit.scaledWidth && fit.htmlFit.scaledHeight
                    ? { width: fit.htmlFit.scaledWidth, height: fit.htmlFit.scaledHeight }
                    : undefined
                }
              >
                <iframe
                  ref={fit.htmlIframeRef}
                  key={`${work.id}-${activeVer.version}`}
                  src={fit.htmlPreviewSrcDoc === null ? rawUrl : undefined}
                  srcDoc={fit.htmlPreviewSrcDoc ?? undefined}
                  title={work.title}
                  className="work-detail-iframe"
                  style={
                    fit.htmlFit.scaled && fit.htmlFit.virtualWidth && fit.htmlFit.virtualHeight
                      ? {
                          width: fit.htmlFit.virtualWidth,
                          height: fit.htmlFit.virtualHeight,
                          transform: `scale(${fit.htmlFit.scale})`,
                        }
                      : undefined
                  }
                  sandbox="allow-scripts allow-downloads"
                  allowFullScreen
                  allow="fullscreen *"
                />
              </div>
            ))}

          {work.kind === "html" && htmlMode === "source" && (
            <pre className="work-detail-code">
              {textLoading ? L("正在读取源码…", "Loading source…") : textContent ?? ""}
            </pre>
          )}

          {work.kind === "image" && (
            <div className="work-detail-image-wrap">
              <img
                src={rawUrl}
                onError={fallbackRef ? () => data.setError(L("图片加载失败", "Image failed to load")) : undefined}
                alt={work.title}
                title={L("点击放大查看", "Click to zoom")}
                onClick={() => setImageZoomOpen(true)}
              />
            </div>
          )}

          {docKind === "pdf" && (
            <iframe
              key={`${work.id}-${activeVer.version}-pdf`}
              src={rawUrl}
              title={work.title}
              className="work-detail-iframe"
            />
          )}

          {docKind === "content_provider" && provider && (
            <PluginViewFrame
              mode="content_provider"
              pluginId={provider.pluginId}
              entry={provider.entry}
              title={provider.title}
              source={{ url: rawUrl, name: activeVer.fileName, size: activeVer.sizeBytes }}
              className="work-detail-iframe"
              onOpenWork={onOpenWork}
            />
          )}

          {(docKind === "text" || docKind === "markdown") &&
            (textLoading ? (
              <div className="works-empty">
                <p>{L("正在读取文档内容…", "Loading document…")}</p>
              </div>
            ) : docKind === "markdown" ? (
              <div className="work-detail-doc">
                <MarkdownContent content={textContent ?? ""} topicId={work.topicId || ""} disableMentions />
              </div>
            ) : (
              <pre className="work-detail-code">{textContent ?? ""}</pre>
            ))}

          {docKind === "unsupported" && (
            <div className="works-empty">
              <FileText size={24} />
              <h3>{L("暂不支持内嵌预览", "Preview unavailable")}</h3>
              <p>
                {L(
                  `「${activeVer.fileName}」可下载后用本机应用打开。`,
                  `Download “${activeVer.fileName}” to open it locally.`,
                )}
              </p>
              {onOpenPreviewPlugins && isOfficeDocument(activeVer.fileName) && (
                <button
                  type="button"
                  className="work-act-btn is-primary"
                  onClick={() => {
                    if (fit.windowExpanded) fit.setWindowExpanded(false);
                    onOpenPreviewPlugins(activeVer.fileName);
                  }}
                >
                  {L("打开预览插件设置", "Preview plugin settings")}
                </button>
              )}
              {desktopApp ? (
                <button
                  type="button"
                  className="work-act-btn"
                  disabled={downloading}
                  onClick={data.handleDownloadClick}
                >
                  {L("下载文件", "Download")}
                </button>
              ) : (
                <a className="work-act-btn" href={downloadUrl} download={activeVer.fileName}>
                  {L("下载文件", "Download")}
                </a>
              )}
            </div>
          )}

          {work.kind === "media" && (
            <div className="work-detail-media-wrap">
              {isVideo ? (
                <video key={rawUrl} src={rawUrl} controls preload="metadata" />
              ) : (
                <div className="work-detail-audio-card">
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <Music size={18} style={{ color: "var(--blue)" }} />
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 600, color: "var(--ink-strong)" }}>{work.title}</div>
                      <div style={{ fontSize: "0.85714rem", color: "var(--ink-3)" }}>
                        {activeVer.fileName} · {formatWorkSize(activeVer.sizeBytes)}
                      </div>
                    </div>
                  </div>
                  <audio key={rawUrl} src={rawUrl} controls preload="metadata" />
                </div>
              )}
            </div>
          )}

          {work.kind !== "html" &&
            work.kind !== "image" &&
            work.kind !== "doc" &&
            work.kind !== "media" && (
              <div className="works-empty">
                <FileText size={24} />
                <p>
                  {L(
                    "该文件类型暂不支持内嵌预览，请点击右上角下载查看。",
                    "Inline preview isn't supported for this file type. Use Download in the top-right corner.",
                  )}
                </p>
              </div>
            )}
        </div>

        {allowWindowFullscreen && isHtmlPreview && !fit.fitHintDismissed && (
          <WorkFitHintBar
            showQuietHint={fit.htmlFit.showQuietHint}
            scale={fit.htmlFit.scale}
            onToggleWindowExpanded={fit.toggleWindowExpanded}
            onSelectFitMode={fit.selectFitMode}
            onDismiss={() => fit.setFitHintDismissed(true)}
          />
        )}
      </div>

      <WorkFitMenu
        open={fit.fitMenuOpen}
        pos={fit.fitMenuPos}
        menuRef={fit.fitMenuRef}
        fitMode={fit.fitMode}
        onSelectFitMode={fit.selectFitMode}
      />

      {imageZoomOpen && work.kind === "image" && (
        <ImageLightbox
          hideSaveWork
          src={rawUrl}
          alt={work.title}
          onClose={() => setImageZoomOpen(false)}
        />
      )}
    </section>
  );

  if (fit.windowExpanded && typeof document !== "undefined") {
    return createPortal(surfaceNode, document.body);
  }
  return surfaceNode;
}
