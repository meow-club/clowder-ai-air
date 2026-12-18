import { ChevronDown, ChevronUp, ExternalLink } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  workHTMLPreviewUrl,
  workVersionRawUrl,
  type Agent,
  type Work,
  type WorkCardRef,
} from "../lib/api";
import { resolveWorkFileKind } from "../lib/workFileKind";
import { useRelayMediaUrl } from "./RelayImage";
import { WorkCardThumbnail } from "./WorkCard";
import { PluginViewFrame, useContentProvider } from "./PluginViewFrame";
import { WORK_KIND_LABELS } from "./WorkPreviewSurface";
import { MarkdownContent } from "./markdown/MarkdownContent";
import "./MessageWorkCard.css";

interface MessageWorkCardProps {
  workRef: WorkCardRef;
  work?: Work;
  topicId: string;
  agents: Agent[];
  /** Optional author prefix shown on standalone system-published cards. */
  publisherName?: string;
  onOpenWork?: (workId: string, version?: number) => void;
}

function guessMimeType(fileName: string, kind: WorkCardRef["kind"]): string {
  const lower = fileName.toLowerCase();
  if (kind === "html") return "text/html";
  if (kind === "image") {
    if (lower.endsWith(".svg")) return "image/svg+xml";
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
    if (lower.endsWith(".webp")) return "image/webp";
    return "image/png";
  }
  if (kind === "doc") {
    if (lower.endsWith(".pdf")) return "application/pdf";
    if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown";
    return "application/octet-stream";
  }
  if (lower.endsWith(".mp4") || lower.endsWith(".webm") || lower.endsWith(".mov")) {
    return "video/mp4";
  }
  return "audio/mpeg";
}

/**
 * Direction B inline work attachment card:
 * - Compact mini-thumbnail + title + version pill + quick inline expand/collapse
 * - Clicking "作品库" or title opens the full WorkPreviewSurface.
 */
export function MessageWorkCard({
  workRef,
  work,
  topicId,
  agents,
  publisherName,
  onOpenWork,
}: MessageWorkCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [docText, setDocText] = useState<string | null>(null);
  const [docLoading, setDocLoading] = useState(false);
  const provider = useContentProvider(workRef.fileName);

  const rawUrl = workVersionRawUrl(workRef.workId, workRef.version);
  const downloadUrl = workVersionRawUrl(workRef.workId, workRef.version, true);
  const previewUrl =
    workRef.kind === "html" ? workHTMLPreviewUrl(workRef.workId, workRef.version) : rawUrl;
  const { resolvedUrl: mediaUrl } = useRelayMediaUrl(expanded ? previewUrl : "");
  const effectiveRawUrl = mediaUrl || previewUrl;
  const matchedVersion = useMemo(
    () =>
      work?.latest?.version === workRef.version
        ? work.latest
        : work?.versions?.find((v) => v.version === workRef.version),
    [work, workRef.version],
  );
  const resolvedMime = useMemo(() => {
    if (matchedVersion?.mimeType) return matchedVersion.mimeType;
    return guessMimeType(workRef.fileName, workRef.kind);
  }, [matchedVersion, workRef.fileName, workRef.kind]);

  const docKind =
    workRef.kind === "doc"
      ? resolveWorkFileKind(workRef.fileName, resolvedMime, Boolean(provider))
      : null;
  const isDocText = docKind === "text" || docKind === "markdown";

  const thumbWork: Work = useMemo(() => {
    const latest =
      matchedVersion &&
      workRef.kind === "doc" &&
      !isDocText &&
      matchedVersion.excerpt
        ? { ...matchedVersion, excerpt: "" }
        : matchedVersion;
    return {
      id: workRef.workId,
      slug: workRef.slug,
      title: workRef.title,
      kind: workRef.kind,
      topicId,
      latestVersion: workRef.version,
      latest: latest ?? {
        id: `${workRef.workId}-v${workRef.version}`,
        workId: workRef.workId,
        version: workRef.version,
        fileName: workRef.fileName,
        mimeType: resolvedMime,
        sizeBytes: 0,
        note: workRef.note,
        createdAt: "",
      },
      createdAt: work?.createdAt ?? "",
      updatedAt: work?.updatedAt ?? "",
    };
  }, [work, workRef, topicId, resolvedMime, matchedVersion, isDocText]);

  const isVideo = workRef.kind === "media" && resolvedMime.startsWith("video/");

  useEffect(() => {
    if (!expanded || !isDocText || !effectiveRawUrl) return;
    let cancelled = false;
    setDocLoading(true);
    fetch(effectiveRawUrl)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((txt) => {
        if (!cancelled) setDocText(txt);
      })
      .catch(() => {
        if (!cancelled) setDocText(null);
      })
      .finally(() => {
        if (!cancelled) setDocLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, isDocText, effectiveRawUrl]);

  const subtitleParts: string[] = [];
  if (publisherName) subtitleParts.push(`${publisherName} 发布`);
  if (workRef.note) subtitleParts.push(workRef.note);
  else if (workRef.fileName) subtitleParts.push(workRef.fileName);

  return (
    <div className="msg-work-card-rich">
      <div className="msg-work-card-head">
        <button
          type="button"
          className="msg-work-mini-thumb"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          aria-label={expanded ? `收起「${workRef.title}」预览` : `展开「${workRef.title}」预览`}
          title={expanded ? "收起原地预览" : "点击原地展开预览"}
        >
          <WorkCardThumbnail work={thumbWork} />
        </button>

        <div className="msg-work-card-main">
          <div className="msg-work-title-line">
            <button
              type="button"
              className="msg-work-title-btn"
              onClick={() => onOpenWork?.(workRef.workId, workRef.version)}
              title={`在作品库查看「${workRef.title}」`}
            >
              {workRef.title}
            </button>
            <span className={`work-kind-badge work-kind-${workRef.kind}`}>
              {WORK_KIND_LABELS[workRef.kind] ?? workRef.kind}
            </span>
            <span className="work-ver-pill">v{workRef.version}</span>
          </div>
          <div className="msg-work-card-sub">{subtitleParts.join(" · ")}</div>
        </div>

        <div className="msg-work-actions">
          <button
            type="button"
            className={`msg-work-action-btn${expanded ? " is-active" : ""}`}
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
          >
            {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            <span>{expanded ? "收起" : "展开"}</span>
          </button>
          {onOpenWork && (
            <button
              type="button"
              className="msg-work-action-btn"
              onClick={() => onOpenWork(workRef.workId, workRef.version)}
              title="在作品库打开（查看版本记录与引用）"
            >
              <span>作品库</span>
              <ExternalLink size={12} />
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="msg-work-inline-stage">
          {workRef.kind === "html" && (
            <iframe
              key={`${workRef.workId}-${workRef.version}`}
              src={effectiveRawUrl}
              title={workRef.title}
              className="msg-work-inline-iframe"
              sandbox="allow-scripts allow-downloads"
              allowFullScreen
              allow="fullscreen *"
            />
          )}

          {workRef.kind === "image" && (
            <div className="msg-work-inline-media">
              <img src={effectiveRawUrl} alt={workRef.title} />
            </div>
          )}

          {docKind === "pdf" && (
            <iframe
              key={`${workRef.workId}-${workRef.version}-pdf`}
              src={effectiveRawUrl}
              title={workRef.title}
              className="msg-work-inline-iframe"
            />
          )}

          {docKind === "content_provider" && provider && (
            <PluginViewFrame
              mode="content_provider"
              pluginId={provider.pluginId}
              entry={provider.entry}
              title={provider.title}
              source={{
                url: rawUrl,
                name: workRef.fileName,
                ...(matchedVersion ? { size: matchedVersion.sizeBytes } : {}),
              }}
              className="msg-work-inline-iframe"
              onOpenWork={onOpenWork}
            />
          )}

          {isDocText && (
            docLoading ? (
              <div className="msg-work-inline-note">正在读取文档…</div>
            ) : docText === null ? (
              <div className="msg-work-inline-note">未能加载文档正文，请点右侧「作品库」查看。</div>
            ) : docKind === "markdown" ? (
              <div className="msg-work-inline-doc">
                <MarkdownContent content={docText} topicId={topicId} agents={agents} />
              </div>
            ) : (
              <pre className="msg-work-inline-code">{docText}</pre>
            )
          )}

          {docKind === "unsupported" && (
            <div className="msg-work-inline-note">
              此格式不支持内嵌预览，可<a href={downloadUrl} download={workRef.fileName} style={{ color: "var(--blue)" }}>下载文件</a>后用本机应用打开。
            </div>
          )}

          {workRef.kind === "media" && (
            <div className="msg-work-inline-media">
              {isVideo ? (
                <video key={effectiveRawUrl} src={effectiveRawUrl} controls preload="metadata" />
              ) : (
                <audio key={effectiveRawUrl} src={effectiveRawUrl} controls preload="metadata" style={{ width: "100%" }} />
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
