import { snapshotTitle } from "../lib/topicImages";
import hljs from "highlight.js/lib/common";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FileDiff,
  FileText,
  Folder,
  FolderOpen,
  FolderSearch,
  MessageSquareQuote,
  Music,
  WrapText,
} from "lucide-react";
import { isOfficeDocument } from "../lib/workFileKind";
import { SaveWorkButton } from "./SaveWork";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  topicFileDownloadUrl,
  ApiError,
  api,
  type Agent,
  type GitDiffResult,
  type Project,
  type TopicFilePreview,
} from "../lib/api";
import {
  buildSideBySideRows,
  parseUnifiedDiff,
  type DiffViewMode,
} from "../lib/diffView";
import {
  basenameOfPath,
  canonicalizeFileRef,
  parentDirOfPath,
  parseLocalFileRef,
} from "../lib/fileRef";
import type { DocumentTab, WorkbenchTab } from "../lib/workbenchTabs";
import { useFileActions } from "./FileContextMenu";
import { FileTypeIcon } from "./FileTypeIcon";
import { ImageLightbox } from "./markdown/FilePreviewModal";
import { MarkdownContent } from "./markdown/MarkdownContent";
import { PluginViewFrame, useContentProvider } from "./PluginViewFrame";
import "./CenterTabViewer.css";

export { makeWorkCenterTab } from "../lib/workbenchTabs";

export type CenterTab = WorkbenchTab;

export function makeFileCenterTab(fileRef: string, projects: Project[]): DocumentTab {
  const parsed = parseLocalFileRef(fileRef);
  const canonical = canonicalizeFileRef(fileRef, projects);
  const title = snapshotTitle(parsed.basename || fileRef);
  return {
    id: `file:${canonical}`,
    kind: "file",
    title,
    fileRef,
    canonicalPath: canonical,
  };
}

export function makeDiffCenterTab(params: {
  repoPath: string;
  repoName: string;
  relPath: string;
  status: string;
}): DocumentTab {
  const title = basenameOfPath(params.relPath) || params.relPath;
  return {
    id: `diff:${params.repoPath.replace(/[\\/]+$/, "")}::${params.relPath}`,
    kind: "diff",
    title,
    ...params,
  };
}

function isMarkdownFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".mdx");
}

function highlightLine(line: string, lang: string): string {
  if (!line) return " ";
  try {
    if (lang && lang !== "text" && hljs.getLanguage(lang)) {
      return hljs.highlight(line, { language: lang, ignoreIllegals: true }).value;
    }
  } catch {
    // ignore highlight errors
  }
  return line.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function readInitialWrap(): boolean {
  try {
    const saved = localStorage.getItem("clowder-viewer-wrap");
    return saved === null ? true : saved === "1";
  } catch {
    return true;
  }
}

interface CenterTabViewerProps {
  topicId: string;
  tab: DocumentTab;
  agents: Agent[];
  onOpenFile: (fileRef: string) => void;
  onQuoteFile: (refText: string) => void;
  onOpenWork?: (workId: string, version?: number) => void;
}

export function CenterTabViewer({
  topicId,
  tab,
  agents,
  onOpenFile,
  onQuoteFile,
  onOpenWork,
}: CenterTabViewerProps) {
  const [softWrap, setSoftWrap] = useState<boolean>(readInitialWrap);

  const toggleWrap = () => {
    setSoftWrap((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("clowder-viewer-wrap", next ? "1" : "0");
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  if (tab.kind === "diff") {
    return (
      <DiffTabContent
        topicId={topicId}
        tab={tab}
        softWrap={softWrap}
        onToggleWrap={toggleWrap}
        onOpenFile={onOpenFile}
        onQuoteFile={onQuoteFile}
      />
    );
  }

  return (
    <FileTabContent
      topicId={topicId}
      tab={tab}
      agents={agents}
      softWrap={softWrap}
      onToggleWrap={toggleWrap}
      onOpenFile={onOpenFile}
      onQuoteFile={onQuoteFile}
      onOpenWork={onOpenWork}
    />
  );
}

interface FileTabContentProps {
  topicId: string;
  tab: Extract<CenterTab, { kind: "file" }>;
  agents: Agent[];
  softWrap: boolean;
  onToggleWrap: () => void;
  onOpenFile: (fileRef: string) => void;
  onQuoteFile: (refText: string) => void;
  onOpenWork?: (workId: string, version?: number) => void;
}

function FileTabContent({
  topicId,
  tab,
  agents,
  softWrap,
  onToggleWrap,
  onOpenFile,
  onQuoteFile,
  onOpenWork,
}: FileTabContentProps) {
  const fileActions = useFileActions();
  const [data, setData] = useState<TopicFilePreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorInfo, setErrorInfo] = useState<{
    message: string;
    code?: string;
    path?: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const [richMode, setRichMode] = useState<"render" | "source">("render");
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [selRange, setSelRange] = useState<{ start: number; end: number } | null>(null);
  const focusRowRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setErrorInfo(null);
    setData(null);
    setSelRange(null);
    setLightboxOpen(false);

    void api
      .getTopicFile(topicId, tab.fileRef)
      .then((res) => {
        if (cancelled) return;
        setData(res);
        const hasFocus = Boolean(res.focusStart && res.focusStart > 0);
        if (hasFocus) {
          const fs = res.focusStart!;
          const fe = res.focusEnd && res.focusEnd >= fs ? res.focusEnd : fs;
          setSelRange({ start: fs, end: fe });
          setRichMode("source");
        } else {
          setSelRange(null);
          setRichMode("render");
        }
      })
      .catch((e) => {
        if (cancelled) return;
        if (e instanceof ApiError) {
          setErrorInfo({ message: e.message, code: e.code, path: e.path });
        } else {
          setErrorInfo({ message: e instanceof Error ? e.message : String(e) });
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [topicId, tab.fileRef]);

  const parsedTabRef = useMemo(() => parseLocalFileRef(tab.fileRef), [tab.fileRef]);
  const previewKind =
    data?.previewKind ??
    (data?.isDir
      ? "dir"
      : data?.isImage
        ? "image"
        : data?.isBinary
          ? "binary"
          : "text");
  const provider = useContentProvider(data && !data.isDir ? data.name || tab.title : undefined);

  const isMd = Boolean(
    data &&
      previewKind === "text" &&
      !data.isImage &&
      !data.isBinary &&
      !data.isDir &&
      isMarkdownFileName(data.name || tab.title),
  );
  const isHtmlPreviewable = Boolean(data && previewKind === "html" && data.sandboxUrl);
  const showRenderedMd = isMd && richMode === "render";
  const showRenderedHtml = isHtmlPreviewable && richMode === "render";
  const isCodeView = Boolean(
    data &&
      (previewKind === "text" || previewKind === "html") &&
      !showRenderedMd &&
      !showRenderedHtml &&
      !data.isImage &&
      !data.isBinary &&
      !data.isDir,
  );

  useEffect(() => {
    if (isCodeView && data && focusRowRef.current) {
      focusRowRef.current.scrollIntoView({ block: "center" });
    }
  }, [data, isCodeView]);

  const lines = useMemo(() => {
    if (!data?.content || !isCodeView) return [];
    const lang = data.language ?? "text";
    return data.content.split("\n").map((raw) => highlightLine(raw, lang));
  }, [data, isCodeView]);

  const startLine = data?.startLine ?? 1;
  const selStart = selRange ? Math.min(selRange.start, selRange.end) : 0;
  const selEnd = selRange ? Math.max(selRange.start, selRange.end) : 0;

  const actionPath = data?.path || errorInfo?.path || tab.fileRef;
  const displayRef = useMemo(() => {
    const base = data?.relPath || parsedTabRef.displayPath || tab.fileRef;
    if (isCodeView && selStart > 0) {
      return selEnd > selStart ? `${base}:${selStart}-${selEnd}` : `${base}:${selStart}`;
    }
    return base;
  }, [data, parsedTabRef.displayPath, tab.fileRef, isCodeView, selStart, selEnd]);

  const quoteLabel =
    isCodeView && selStart > 0
      ? selEnd > selStart
        ? `引用 L${selStart}-${selEnd}`
        : `引用 L${selStart}`
      : "引用";

  const handleCopyPath = () => {
    void navigator.clipboard?.writeText(displayRef);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  const handleLineClick = (lineNo: number, shiftKey: boolean) => {
    if (shiftKey && selRange) {
      setSelRange({ start: selRange.start, end: lineNo });
    } else if (selRange && selRange.start === lineNo && selRange.end === lineNo) {
      setSelRange(null);
    } else {
      setSelRange({ start: lineNo, end: lineNo });
    }
  };

  const downloadHref =
    data?.downloadUrl ||
    (data?.rawUrl &&
      (data.rawUrl.includes("?") ? `${data.rawUrl}&download=1` : `${data.rawUrl}?download=1`));
  const canRevealInTree = Boolean(fileActions?.canRevealInFileTree(actionPath));
  const showDownloadBtn = Boolean(
    downloadHref &&
      (previewKind === "image" ||
        previewKind === "pdf" ||
        previewKind === "video" ||
        previewKind === "audio" ||
        previewKind === "binary"),
  );

  return (
    <div className="center-viewer">
      <div className="center-viewer-bar">
        <div
          className="center-viewer-meta"
          onContextMenu={(e) => {
            fileActions?.openContextMenu(e, {
              fileRef: actionPath,
              label: data?.name || tab.title,
              isDir: data?.isDir,
              imageSrc: data?.isImage ? data.rawUrl : undefined,
              downloadUrl: downloadHref,
              hideOpenInTab: true,
            });
          }}
        >
          <span className="center-viewer-path" title={data?.path || parsedTabRef.displayPath}>
            {data?.relPath || parsedTabRef.displayPath}
          </span>
          {data && (
            <span className="center-viewer-info">
              {data.isDir
                ? `${data.entries?.length ?? 0} 项`
                : `${formatBytes(data.size)}${data.totalLines ? ` · ${data.totalLines} 行` : ""}`}
            </span>
          )}
        </div>

        <div className="center-viewer-actions">
          {data && !data.isDir && (data.isImage || isOfficeDocument(data.name) || previewKind === "audio" || previewKind === "video" || /\.(html?|pdf|md|markdown)$/i.test(data.name)) && (
            <SaveWorkButton iconSize={13.5} className="center-viewer-icon-btn" source={{ src: data.downloadUrl || topicFileDownloadUrl(topicId, data.path), name: data.name }} />
          )}
          {(isMd || isHtmlPreviewable) && (
            <div className="center-viewer-seg" role="tablist" aria-label="视图模式">
              <button
                type="button"
                role="tab"
                aria-selected={richMode === "render"}
                className={`center-viewer-seg-btn${richMode === "render" ? " is-active" : ""}`}
                onClick={() => setRichMode("render")}
              >
                {isHtmlPreviewable ? "预览" : "阅读"}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={richMode === "source"}
                className={`center-viewer-seg-btn${richMode === "source" ? " is-active" : ""}`}
                onClick={() => setRichMode("source")}
              >
                源码
              </button>
            </div>
          )}

          {isCodeView && (
            <button
              type="button"
              className={`center-viewer-icon-btn${softWrap ? " is-active" : ""}`}
              onClick={onToggleWrap}
              title={softWrap ? "关闭自动换行" : "开启自动换行"}
              aria-label={softWrap ? "关闭自动换行" : "开启自动换行"}
              aria-pressed={softWrap}
            >
              <WrapText size={13.5} />
            </button>
          )}

          {fileActions && canRevealInTree && (
            <button
              type="button"
              className="center-viewer-icon-btn"
              onClick={() => fileActions.revealInFileTree(actionPath)}
              title="在文件树中定位"
              aria-label="在文件树中定位"
            >
              <FolderSearch size={13.5} />
            </button>
          )}

          {fileActions && (
            <>
              <button
                type="button"
                className="center-viewer-icon-btn"
                onClick={() => void fileActions.revealInFileManager(actionPath)}
                title={fileActions.revealLabel}
                aria-label={fileActions.revealLabel}
              >
                <FolderOpen size={13.5} />
              </button>
              <button
                type="button"
                className="center-viewer-icon-btn"
                onClick={() => void fileActions.openInDefaultApp(actionPath)}
                title="用默认应用打开"
                aria-label="用默认应用打开"
              >
                <ExternalLink size={13.5} />
              </button>
            </>
          )}

          {showDownloadBtn && downloadHref && (
            <a
              href={downloadHref}
              download={data?.name || tab.title}
              className="center-viewer-btn"
              title="下载文件"
            >
              <Download size={12.5} />
              <span>下载</span>
            </a>
          )}

          <button
            type="button"
            className={`center-viewer-btn${isCodeView && selStart > 0 ? " is-accent" : ""}`}
            onClick={() => onQuoteFile(`\`${displayRef}\``)}
            title="引用到对话输入框"
          >
            <MessageSquareQuote size={12.5} />
            <span>{quoteLabel}</span>
          </button>

          <button
            type="button"
            className={`center-viewer-btn${copied ? " is-copied" : ""}`}
            onClick={handleCopyPath}
            title="复制路径"
          >
            {copied ? <Check size={12.5} /> : <Copy size={12.5} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        </div>
      </div>

      <div className={`center-viewer-body${showRenderedMd ? " is-doc" : ""}`}>
        {loading ? (
          <div className="md-file-modal-state">正在读取文件…</div>
        ) : errorInfo ? (
          <div className="center-viewer-fallback">
            <div className="center-viewer-fallback-title">
              {errorInfo.code === "permission_denied"
                ? "无权读取该文件"
                : errorInfo.code === "not_found"
                  ? "找不到该文件"
                  : "无法预览文件"}
            </div>
            <div className="center-viewer-fallback-sub">
              {errorInfo.code === "permission_denied"
                ? "当前系统账号没有此文件或目录的读取权限；你可以尝试在文件管理器中查看。"
                : errorInfo.code === "not_found"
                  ? "文件可能已被移动、重命名或清理。"
                  : errorInfo.message}
            </div>
            <div className="center-viewer-fallback-path">{errorInfo.path || parsedTabRef.displayPath}</div>
            {fileActions && errorInfo.code === "permission_denied" && (
              <div className="center-viewer-fallback-actions">
                <button
                  type="button"
                  className="center-viewer-action-pill is-primary"
                  onClick={() => void fileActions.revealInFileManager(actionPath)}
                >
                  <FolderOpen size={13.5} />
                  <span>{fileActions.revealLabel}</span>
                </button>
                <button
                  type="button"
                  className="center-viewer-action-pill"
                  onClick={() => void fileActions.openInDefaultApp(actionPath)}
                >
                  <ExternalLink size={13.5} />
                  <span>用默认应用打开</span>
                </button>
              </div>
            )}
          </div>
        ) : provider && downloadHref ? (
          <PluginViewFrame mode="content_provider" pluginId={provider.pluginId} entry={provider.entry} title={provider.title} source={{ url: downloadHref, name: data?.name || tab.title, size: data?.size }} className="center-viewer-embed" onOpenWork={onOpenWork} />
        ) : previewKind === "image" && data?.rawUrl ? (
          <div className="center-viewer-img-wrap">
            <img
              src={data.rawUrl}
              alt={data.name}
              title="点击放大查看（右键更多操作）"
              className="center-viewer-img"
              onClick={() => setLightboxOpen(true)}
              onContextMenu={(e) => {
                fileActions?.openContextMenu(e, {
                  fileRef: actionPath,
                  label: data.name,
                  imageSrc: data.rawUrl,
                  downloadUrl: downloadHref,
                  hideOpenInTab: true,
                  onOpenLightbox: () => setLightboxOpen(true),
                });
              }}
            />
          </div>
        ) : previewKind === "pdf" && data?.rawUrl ? (
          <iframe src={data.rawUrl} title={data.name} className="center-viewer-embed" />
        ) : previewKind === "video" && data?.rawUrl ? (
          <div className="center-viewer-media-wrap">
            <video controls src={data.rawUrl} className="center-viewer-video" />
          </div>
        ) : previewKind === "audio" && data?.rawUrl ? (
          <div className="center-viewer-fallback">
            <Music size={28} className="center-viewer-fallback-ico" />
            <div className="center-viewer-fallback-title">{data.name}</div>
            <div className="center-viewer-fallback-sub">{formatBytes(data.size)}</div>
            <audio controls src={data.rawUrl} className="center-viewer-audio" />
          </div>
        ) : previewKind === "dir" && data ? (
          <div className="center-viewer-dir">
            <div className="center-viewer-dir-head">
              <Folder size={15} className="center-viewer-dir-ico" />
              <span>{data.relPath || data.name}</span>
              <span className="center-viewer-info">{data.entries?.length ?? 0} 项</span>
            </div>
            {(data.entries ?? []).length === 0 ? (
              <div className="md-file-modal-state">空目录</div>
            ) : (
              <div className="center-viewer-dir-list">
                {(data.entries ?? []).map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    className="center-viewer-dir-row"
                    onClick={() => onOpenFile(entry.path)}
                    onContextMenu={(e) => {
                      fileActions?.openContextMenu(e, {
                        fileRef: entry.path,
                        label: entry.name,
                        isDir: entry.isDir,
                      });
                    }}
                  >
                    {entry.isDir ? (
                      <Folder size={15} className="center-viewer-dir-ico" />
                    ) : (
                      <FileTypeIcon name={entry.name} size={15} />
                    )}
                    <span className="center-viewer-dir-name">{entry.name}</span>
                  </button>
                ))}
              </div>
            )}
            {data.truncated && (
              <div className="md-file-truncated">目录项较多，仅展示前 {data.entries?.length ?? 0} 项</div>
            )}
          </div>
        ) : showRenderedHtml && data?.sandboxUrl ? (
          <iframe
            src={data.sandboxUrl}
            title={data.name}
            sandbox="allow-scripts allow-downloads"
            allowFullScreen
            allow="fullscreen *"
            className="center-viewer-embed"
          />
        ) : data?.isBinary ? (
          <div className="center-viewer-fallback">
            <FileTypeIcon name={data.name || tab.title} size={28} />
            <div className="center-viewer-fallback-title">{data.name}</div>
            <div className="center-viewer-fallback-sub">
              {formatBytes(data.size)} · 此文件不支持直接文本预览
            </div>
            <div className="center-viewer-fallback-actions">
              {fileActions && (
                <>
                  <button
                    type="button"
                    className="center-viewer-action-pill is-primary"
                    onClick={() => void fileActions.openInDefaultApp(actionPath)}
                  >
                    <ExternalLink size={13.5} />
                    <span>用默认应用打开</span>
                  </button>
                  <button
                    type="button"
                    className="center-viewer-action-pill"
                    onClick={() => void fileActions.revealInFileManager(actionPath)}
                  >
                    <FolderOpen size={13.5} />
                    <span>{fileActions.revealLabel}</span>
                  </button>
                </>
              )}
              {downloadHref && (
                <a
                  href={downloadHref}
                  download={data.name || tab.title}
                  className="center-viewer-action-pill"
                >
                  <Download size={13.5} />
                  <span>下载文件</span>
                </a>
              )}
            </div>
          </div>
        ) : showRenderedMd ? (
          <div className="center-viewer-doc">
            <MarkdownContent
              content={data?.content ?? ""}
              topicId={topicId}
              basePath={data?.path ? parentDirOfPath(data.path) : undefined}
              agents={agents}
              onOpenFile={onOpenFile}
            />
            {data?.truncated && (
              <div className="md-file-truncated">
                已截取第 {data.startLine}–{data.endLine} 行（共 {data.totalLines} 行）
              </div>
            )}
          </div>
        ) : (
          <div className={`md-file-lines${softWrap ? " is-wrap" : ""}`}>
            {lines.map((htmlLine, idx) => {
              const lineNo = startLine + idx;
              const isSelected = selStart > 0 && lineNo >= selStart && lineNo <= selEnd;
              const isFocusTarget = lineNo === (data?.focusStart ?? 0);
              return (
                <div
                  key={lineNo}
                  ref={isFocusTarget ? focusRowRef : undefined}
                  className={`md-file-line${isSelected ? " is-focus" : ""}`}
                >
                  <button
                    type="button"
                    className="md-file-ln is-selectable"
                    title="点击选中行（Shift 连选多行）"
                    onClick={(e) => handleLineClick(lineNo, e.shiftKey)}
                  >
                    {lineNo}
                  </button>
                  <span
                    className="md-file-code hljs"
                    dangerouslySetInnerHTML={{ __html: htmlLine }}
                  />
                </div>
              );
            })}
            {data?.truncated && (
              <div className="md-file-truncated">
                已截取第 {data.startLine}–{data.endLine} 行（共 {data.totalLines} 行）
              </div>
            )}
          </div>
        )}
      </div>

      {lightboxOpen && data?.isImage && data.rawUrl && (
        <ImageLightbox
          src={data.rawUrl}
          alt={data.name}
          fileRef={actionPath}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </div>
  );
}

interface DiffTabContentProps {
  topicId: string;
  tab: Extract<CenterTab, { kind: "diff" }>;
  softWrap: boolean;
  onToggleWrap: () => void;
  onOpenFile: (fileRef: string) => void;
  onQuoteFile: (refText: string) => void;
}

function DiffTabContent({
  topicId,
  tab,
  softWrap,
  onToggleWrap,
  onOpenFile,
  onQuoteFile,
}: DiffTabContentProps) {
  const fileActions = useFileActions();
  const [data, setData] = useState<GitDiffResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [diffView, setDiffView] = useState<DiffViewMode>("unified");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setData(null);

    void api
      .getTopicGitDiff(topicId, tab.repoPath, tab.relPath)
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [topicId, tab.repoPath, tab.relPath]);

  const parsed = useMemo(() => parseUnifiedDiff(data?.diff ?? ""), [data?.diff]);
  const sideBySideRows = useMemo(() => buildSideBySideRows(parsed), [parsed]);
  const stats = useMemo(() => {
    let add = 0;
    let del = 0;
    for (const line of parsed) {
      if (line.kind === "add") add += 1;
      else if (line.kind === "del") del += 1;
    }
    return { add, del };
  }, [parsed]);

  const handleCopyPath = () => {
    void navigator.clipboard?.writeText(tab.relPath);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  return (
    <div className="center-viewer">
      <div className="center-viewer-bar">
        <div
          className="center-viewer-meta"
          onContextMenu={(e) => {
            if (!data?.fullPath) return;
            fileActions?.openContextMenu(e, {
              fileRef: data.fullPath,
              label: tab.title,
            });
          }}
        >
          <FileDiff size={13.5} style={{ color: "var(--ink-3)", flexShrink: 0 }} />
          <span className="center-viewer-path" title={data?.fullPath || tab.relPath}>
            {tab.relPath}
          </span>
          <span className={`git-status-badge is-${tab.status.toLowerCase()}`}>{tab.status}</span>
          {(stats.add > 0 || stats.del > 0) && (
            <span className="git-diff-stat">
              {stats.add > 0 && <span className="is-add">+{stats.add}</span>}
              {stats.del > 0 && <span className="is-del">-{stats.del}</span>}
            </span>
          )}
        </div>

        <div className="center-viewer-actions">
          {data && !data.isBinary && parsed.length > 0 && (
            <div className="center-viewer-seg" role="group" aria-label="差异视图">
              <button
                type="button"
                aria-pressed={diffView === "unified"}
                className={`center-viewer-seg-btn${diffView === "unified" ? " is-active" : ""}`}
                onClick={() => setDiffView("unified")}
                title="统一差异视图"
              >
                Unified
              </button>
              <button
                type="button"
                aria-pressed={diffView === "side-by-side"}
                className={`center-viewer-seg-btn${diffView === "side-by-side" ? " is-active" : ""}`}
                onClick={() => setDiffView("side-by-side")}
                title="左右并排对比"
              >
                Side-by-Side
              </button>
            </div>
          )}

          <button
            type="button"
            className={`center-viewer-icon-btn${softWrap ? " is-active" : ""}`}
            onClick={onToggleWrap}
            title={softWrap ? "关闭自动换行" : "开启自动换行"}
            aria-label={softWrap ? "关闭自动换行" : "开启自动换行"}
            aria-pressed={softWrap}
          >
            <WrapText size={13.5} />
          </button>

          {tab.status !== "D" && data?.fullPath && fileActions && (
            <>
              <button
                type="button"
                className="center-viewer-icon-btn"
                onClick={() => fileActions.revealInFileTree(data.fullPath)}
                title="在文件树中定位"
                aria-label="在文件树中定位"
              >
                <FolderSearch size={13.5} />
              </button>
              <button
                type="button"
                className="center-viewer-icon-btn"
                onClick={() => void fileActions.revealInFileManager(data.fullPath)}
                title={fileActions.revealLabel}
                aria-label={fileActions.revealLabel}
              >
                <FolderOpen size={13.5} />
              </button>
              <button
                type="button"
                className="center-viewer-icon-btn"
                onClick={() => void fileActions.openInDefaultApp(data.fullPath)}
                title="用默认应用打开"
                aria-label="用默认应用打开"
              >
                <ExternalLink size={13.5} />
              </button>
            </>
          )}

          {tab.status !== "D" && data?.fullPath && (
            <button
              type="button"
              className="center-viewer-btn"
              onClick={() => onOpenFile(data.fullPath)}
              title="查看完整文件"
            >
              <FileText size={12.5} />
              <span>完整文件</span>
            </button>
          )}

          <button
            type="button"
            className="center-viewer-btn"
            onClick={() => onQuoteFile(`\`${tab.repoName}/${tab.relPath}\``)}
            title="引用路径到对话输入框"
          >
            <MessageSquareQuote size={12.5} />
            <span>引用</span>
          </button>

          <button
            type="button"
            className={`center-viewer-btn${copied ? " is-copied" : ""}`}
            onClick={handleCopyPath}
            title="复制路径"
          >
            {copied ? <Check size={12.5} /> : <Copy size={12.5} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        </div>
      </div>

      <div className="center-viewer-body">
        {loading ? (
          <div className="md-file-modal-state">正在读取更改…</div>
        ) : error ? (
          <div className="md-file-modal-state is-error">无法读取 diff：{error}</div>
        ) : data?.isBinary ? (
          <div className="md-file-modal-state">二进制文件更改，不支持文本 diff 预览</div>
        ) : parsed.length === 0 ? (
          <div className="md-file-modal-state">无文本内容差异</div>
        ) : diffView === "side-by-side" ? (
          <div className={`git-diff-sbs${softWrap ? " is-wrap" : ""}`}>
            {sideBySideRows.map((row, i) =>
              row.kind === "meta" || row.kind === "hunk" ? (
                <div
                  key={i}
                  className={`git-diff-sbs-full ${
                    row.kind === "hunk" ? "is-hunk" : "is-meta"
                  }`}
                >
                  {row.text || " "}
                </div>
              ) : (
                <Fragment key={i}>
                  <div className={`git-diff-sbs-cell is-old ${sideBySideCellClass(row.old.kind)}`}>
                    <span className="git-diff-ln">{row.old.lineNo}</span>
                    <span className="git-diff-code">{row.old.text || " "}</span>
                  </div>
                  <div className={`git-diff-sbs-cell is-new ${sideBySideCellClass(row.new.kind)}`}>
                    <span className="git-diff-ln">{row.new.lineNo}</span>
                    <span className="git-diff-code">{row.new.text || " "}</span>
                  </div>
                </Fragment>
              ),
            )}
            {data?.truncated && (
              <div className="md-file-truncated">差异内容超过 256 KB，已截断显示</div>
            )}
          </div>
        ) : (
          <div className={`git-diff-lines${softWrap ? " is-wrap" : ""}`}>
            {parsed.map((line, i) => (
              <div key={i} className={`git-diff-line is-${line.kind}`}>
                <span className="git-diff-ln">{line.oldLine}</span>
                <span className="git-diff-ln">{line.newLine}</span>
                <span className="git-diff-code">{line.text || " "}</span>
              </div>
            ))}
            {data?.truncated && (
              <div className="md-file-truncated">差异内容超过 256 KB，已截断显示</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function sideBySideCellClass(kind: "ctx" | "add" | "del" | "empty"): string {
  if (kind === "add") return "is-add";
  if (kind === "del") return "is-del";
  if (kind === "empty") return "is-empty";
  return "is-ctx";
}
