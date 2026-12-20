import { WorkingIndicator } from "./WorkingIndicator";
import { hasPinnedWork } from "../lib/approvalCard";
import type { WorkCardRef } from "../lib/api";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronLeft,
  Code2,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Film,
  FolderOpen,
  Library,
  Maximize2,
  MessageSquareQuote,
  Minimize2,
  Music,
  Scan,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  api,
  workHTMLPreviewUrl,
  workVersionRawUrl,
  type Agent,
  type Locale,
  type Work,
  type WorkKind,
  type WorkVersion,
} from "../lib/api";
import { tr, useI18n } from "../lib/i18n";
import { useRelayMediaUrl } from "./RelayImage";
import { isDesktopApp } from "../lib/desktopBridge";
import {
  openExternalLink,
  openQuickBrowserLink,
  supportsDesktopQuickBrowser,
} from "../lib/openRouter";
import { isImeComposing } from "../lib/ime";
import {
  deleteCached,
  deleteCachedByPrefix,
  fetchCached,
  getCached,
  setCached,
  VIEW_CACHE_KEYS,
} from "../lib/viewCache";
import {
  createWorkDownloadController,
  workDownloadKey,
  type WorkDownloadState,
} from "../lib/workDownload";
import { isOfficeDocument, resolveWorkFileKind } from "../lib/workFileKind";
import {
  buildWorkPreviewSrcDoc,
  mergeDetectedWideWidth,
  parseWorkPreviewMetrics,
  resolveWorkOpenExternalUrl,
  resolveWorkPreviewFit,
  type WorkPreviewFitMode,
} from "../lib/workPreviewFit";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { ImageLightbox } from "./markdown/FilePreviewModal";
import { MarkdownContent } from "./markdown/MarkdownContent";
import { PluginViewFrame, useContentProvider } from "./PluginViewFrame";
import { SelectField } from "./SelectField";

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

function workDetailCacheKey(workId: string, hostId?: string): string {
  return `${VIEW_CACHE_KEYS.workDetailPrefix}${hostId ? hostId + ":" : ""}${workId}`;
}

function workTextCacheKey(workId: string, version: number, hostId?: string): string {
  return `${VIEW_CACHE_KEYS.workTextPrefix}${hostId ? hostId + ":" : ""}${workId}:v${version}`;
}

export function WorkPreviewSurface({
  workId,
  initialWork = null,
  initialVersion, hostId, fallbackRef, onReturn, onFeedback, allowWindowFullscreen = true,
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
  const { L, resolvedLocale } = useI18n();
  const seedWork = fallbackRef ? null : getCached<Work>(workDetailCacheKey(workId, hostId)) ?? initialWork ?? null;
  const [work, setWork] = useState<Work | null>(seedWork);
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<number | null>(
    initialVersion ?? seedWork?.latestVersion ?? null,
  );
  const [titleDraft, setTitleDraft] = useState(seedWork?.title ?? "");
  const [htmlMode, setHtmlMode] = useState<"preview" | "source">("preview");
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textLoading, setTextLoading] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [imageZoomOpen, setImageZoomOpen] = useState(false);

  const htmlFrameId = useId();
  const stageRef = useRef<HTMLDivElement>(null);
  const htmlIframeRef = useRef<HTMLIFrameElement>(null);
  const fitBtnRef = useRef<HTMLButtonElement>(null);
  const fitMenuRef = useRef<HTMLDivElement>(null);

  const [windowExpanded, setWindowExpanded] = useState(false);
  const [desktopTopInset, setDesktopTopInset] = useState(0);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [fitMode, setFitMode] = useState<WorkPreviewFitMode>("auto");
  const [fitMenuOpen, setFitMenuOpen] = useState(false);
  const [fitMenuPos, setFitMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [detectedWideWidth, setDetectedWideWidth] = useState<number | null>(null);
  const [measuredHeight, setMeasuredHeight] = useState<number>(0);
  const [fitHintDismissed, setFitHintDismissed] = useState(false);

  // Keep desktop titlebar unobstructed when expanded to fill the window.
  useLayoutEffect(() => {
    if (!windowExpanded) return;
    const measure = () => {
      const bar = document.querySelector<HTMLElement>(".desktop-titlebar");
      const h = bar ? Math.round(bar.getBoundingClientRect().height) : 0;
      setDesktopTopInset((prev) => (prev === h ? prev : h));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [windowExpanded]);

  // Escape closes the window-fullscreen preview (unless a higher-priority modal/lightbox is open).
  useEffect(() => {
    if (!windowExpanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector(".modal-backdrop, .md-lightbox-backdrop")) return;
      if (fitMenuOpen) {
        setFitMenuOpen(false);
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      setWindowExpanded(false);
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [windowExpanded, fitMenuOpen]);

  const toggleWindowExpanded = () => {
    setFitMenuOpen(false);
    setWindowExpanded((prev) => !prev);
  };

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  useEffect(() => {
    let cancelled = false;
    const cached = fallbackRef ? null : getCached<Work>(workDetailCacheKey(workId, hostId)) ?? initialWork ?? null;
    if (cached) {
      setWork(cached);
      setTitleDraft(cached.title);
      setSelectedVersion(initialVersion ?? cached.latestVersion);
    } else {
      setWork(null);
    }
    setLoading(true);
    setError(null);
    setConfirmDelete(false);
    setHtmlMode("preview");
    setImageZoomOpen(false);
    setFitMode("auto");
    setFitMenuOpen(false);
    setDetectedWideWidth(null);
    setMeasuredHeight(0);
    setFitHintDismissed(false);
    void fetchCached(workDetailCacheKey(workId, hostId), () => api.getWork(workId, hostId), {
      force: Boolean(fallbackRef || retry),
      bucketPrefix: VIEW_CACHE_KEYS.workDetailPrefix,
      maxBucketEntries: 24,
    })
      .then((res) => {
        if (cancelled) return;
        if (fallbackRef && !hasPinnedWork(res, fallbackRef)) {
          setWork(null);
          setError(tr("原版本已失效", "Pinned version unavailable"));
          return;
        }
        setWork(res);
        setTitleDraft(res.title);
        if (
          initialVersion &&
          res.versions?.some((v) => v.version === initialVersion)
        ) {
          setSelectedVersion(initialVersion);
        } else {
          setSelectedVersion(res.latestVersion);
        }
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
  }, [workId, initialVersion, initialWork, retry, hostId, fallbackRef?.workId, fallbackRef?.version]);

  const versions = fallbackRef
    ? work?.versions?.filter(v => v.version === initialVersion) ?? []
    : work?.versions ?? (work?.latest ? [work.latest] : []);
  const activeVer: WorkVersion | null = useMemo(() => {
    if (!versions.length) return null;
    if (selectedVersion != null) {
      const hit = versions.find((v) => v.version === selectedVersion);
      if (hit || initialVersion) return hit ?? null;
    }
    return versions[0];
  }, [versions, selectedVersion, initialVersion]);
  useEffect(() => {
    if (!loading && !error && work?.id === workId && activeVer) {
      onWorkResolved?.(work, activeVer.version);
    }
  }, [loading, error, work, workId, activeVer, onWorkResolved]);

  const media = useRelayMediaUrl(work && activeVer
    ? work.kind === "html" && htmlMode === "preview"
      ? workHTMLPreviewUrl(work.id, activeVer.version)
      : workVersionRawUrl(work.id, activeVer.version)
    : null, hostId, retry);
  const activeWorkId = work?.id ?? "";
  const activeVersionNum = activeVer?.version ?? 0;
  const downloadScopeKey =
    activeWorkId && activeVersionNum > 0 ? workDownloadKey(activeWorkId, activeVersionNum) : "";
  const [downloadState, setDownloadState] = useState<WorkDownloadState | null>(null);
  const downloadControllerRef = useRef<ReturnType<typeof createWorkDownloadController> | null>(null);
  useEffect(() => {
    setDownloadState(null);
    if (!downloadScopeKey) {
      downloadControllerRef.current = null;
      return;
    }
    const controller = createWorkDownloadController(
      activeWorkId,
      activeVersionNum,
      {
        downloadWorkVersion: (id, version) => api.downloadWorkVersion(id, version),
        revealWorkDownload: (id, version, index) => api.revealWorkDownload(id, version, index),
      },
      (next) => setDownloadState(next),
    );
    downloadControllerRef.current = controller;
    return () => {
      if (downloadControllerRef.current === controller) {
        downloadControllerRef.current = null;
      }
      controller.dispose();
    };
  }, [downloadScopeKey, activeWorkId, activeVersionNum]);
  const provider = useContentProvider(activeVer?.fileName);
  const docKind =
    work && work.kind === "doc" && activeVer
      ? resolveWorkFileKind(activeVer.fileName, activeVer.mimeType, Boolean(provider))
      : null;

  const HTML_PROBE_MAX_BYTES = 2 * 1024 * 1024;
  const shouldProbeHtml = Boolean(
    work &&
      activeVer &&
      work.kind === "html" &&
      htmlMode === "preview" &&
      activeVer.sizeBytes <= HTML_PROBE_MAX_BYTES,
  );
  const needsTextFetch = Boolean(
    work &&
      activeVer &&
      (docKind === "text" ||
        docKind === "markdown" ||
        (work.kind === "html" && (htmlMode === "source" || shouldProbeHtml))),
  );

  // Reset measured HTML layout when switching versions.
  useEffect(() => {
    setDetectedWideWidth(null);
    setMeasuredHeight(0);
    setFitHintDismissed(false);
  }, [work?.id, activeVer?.version]);

  // Track stage container width/height for live fit scaling while resizing the pane.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const sync = () => {
      const rect = el.getBoundingClientRect();
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      setStageSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
    };
    sync();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", sync);
      return () => window.removeEventListener("resize", sync);
    }
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [windowExpanded, work?.id, activeVer?.version, htmlMode]);

  const htmlFit = useMemo(
    () =>
      resolveWorkPreviewFit({
        mode: fitMode,
        stageWidth: stageSize.width,
        stageHeight: stageSize.height,
        windowExpanded,
        detectedWideWidth,
        measuredHeight,
      }),
    [fitMode, stageSize.width, stageSize.height, windowExpanded, detectedWideWidth, measuredHeight],
  );
  const htmlScaledRef = useRef(htmlFit.scaled);
  htmlScaledRef.current = htmlFit.scaled;

  // Receive read-only overflow / squish metrics from the sandboxed HTML work preview iframe.
  useEffect(() => {
    if (!work || work.kind !== "html" || htmlMode !== "preview") return;
    const onMessage = (ev: MessageEvent) => {
      if (!htmlIframeRef.current || ev.source !== htmlIframeRef.current.contentWindow) return;
      const metrics = parseWorkPreviewMetrics(ev.data, htmlFrameId);
      if (!metrics) return;
      if (metrics.naturalHeight > 0) {
        setMeasuredHeight((prev) =>
          Math.abs(prev - metrics.naturalHeight) > 8 ? metrics.naturalHeight : prev,
        );
      }
      setDetectedWideWidth((prev) =>
        mergeDetectedWideWidth(prev, metrics, htmlScaledRef.current),
      );
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [work, htmlMode, htmlFrameId]);

  // Position and dismiss the zoom popover cleanly.
  useLayoutEffect(() => {
    if (!fitMenuOpen) {
      setFitMenuPos(null);
      return;
    }
    const position = () => {
      const btn = fitBtnRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const menuW = 204;
      const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.right - menuW));
      const top = Math.min(window.innerHeight - 190, rect.bottom + 6);
      setFitMenuPos({ top, left });
    };
    position();
    window.addEventListener("resize", position);
    return () => window.removeEventListener("resize", position);
  }, [fitMenuOpen]);

  useEffect(() => {
    if (!fitMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (fitBtnRef.current?.contains(target) || fitMenuRef.current?.contains(target)) return;
      setFitMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setFitMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [fitMenuOpen]);

  const htmlPreviewSrcDoc = useMemo(() => {
    if (!shouldProbeHtml || textContent === null) return null;
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    return buildWorkPreviewSrcDoc(textContent, htmlFrameId, origin);
  }, [shouldProbeHtml, textContent, htmlFrameId]);

  useEffect(() => {
    if (!work || !activeVer || !needsTextFetch || !media.resolvedUrl) {
      setTextContent(null);
      return;
    }
    let cancelled = false;
    const textKey = workTextCacheKey(work.id, activeVer.version, hostId);
    const cachedText = getCached<string>(textKey);
    if (cachedText !== undefined) {
      setTextContent(cachedText);
      setTextLoading(false);
      return;
    }
    setTextLoading(true);
    const url = media.resolvedUrl;
    void fetch(url)
      .then(async (res) => {
        if (!res.ok) throw new Error(tr(`加载失败 (${res.status})`, `Failed to load (${res.status})`));
        return res.text();
      })
      .then((txt) => {
        setCached(textKey, txt, {
          bucketPrefix: VIEW_CACHE_KEYS.workTextPrefix,
          maxBucketEntries: 24,
        });
        if (!cancelled) setTextContent(txt);
      })
      .catch((e) => {
        if (!cancelled) {
          if (fallbackRef) { setError(e instanceof Error ? e.message : String(e)); return; }
          const msg = e instanceof Error ? e.message : String(e);
          setTextContent(
            work.kind === "html" && htmlMode === "preview"
              ? null
              : tr(`加载内容失败：${msg}`, `Failed to load content: ${msg}`),
          );
        }
      })
      .finally(() => {
        if (!cancelled) setTextLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [work?.id, activeVer?.version, needsTextFetch, media.resolvedUrl, hostId, retry, fallbackRef?.workId, fallbackRef?.version]);

  const commitTitle = async () => {
    if (!work) return;
    const next = titleDraft.trim();
    if (!next || next === work.title) {
      setTitleDraft(work.title);
      return;
    }
    try {
      const updated = await api.updateWorkTitle(work.id, next);
      setCached(workDetailCacheKey(work.id), updated, {
        bucketPrefix: VIEW_CACHE_KEYS.workDetailPrefix,
        maxBucketEntries: 24,
      });
      setWork(updated);
      setTitleDraft(updated.title);
      onWorkUpdated?.(updated);
    } catch {
      setTitleDraft(work.title);
    }
  };

  const handleDelete = async () => {
    if (!work) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    try {
      await api.deleteWork(work.id);
      deleteCached(workDetailCacheKey(work.id));
      deleteCachedByPrefix(`${VIEW_CACHE_KEYS.workTextPrefix}${work.id}:`);
      onWorkDeleted?.(work.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  if (error || !work || !activeVer || media.loading || media.failed) {
    const pending = !error && (media.loading || (loading && !activeVer));
    return (
      <section className="work-detail">
        {onBack && (
          <header className="work-detail-head">
            <button type="button" className="work-crumb-back" onClick={onBack}>
              <ChevronLeft size={15} />{L("作品", "Works")}
            </button>
          </header>
        )}
        <div className="works-empty" role="status">
          {pending ? <p>{L("正在加载作品…", "Loading work…")}</p> : (
            <>
              <h3>{L("无法打开作品", "Unable to open work")}</h3>
              <p>
                {(fallbackRef && error && /not found/i.test(error) ? null : error) ||
                  (media.failed
                    ? L("文件加载失败", "Failed to load file")
                    : L("作品不存在或已被删除", "This work does not exist or has been deleted"))}
              </p>
              <WorkRecovery fallbackRef={fallbackRef} onReturn={onReturn} onFeedback={onFeedback}
                onRetry={() => setRetry(n => n + 1)} />
            </>
          )}
        </div>
      </section>
    );
  }

  const rawUrl = media.resolvedUrl;
  const externalPreviewUrl = resolveWorkOpenExternalUrl(
    work.kind === "html"
      ? workHTMLPreviewUrl(work.id, activeVer.version)
      : rawUrl,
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
  const downloadUrl = rawUrl.startsWith("blob:") ? rawUrl : workVersionRawUrl(work.id, activeVer.version, true);
  const downloadKey = workDownloadKey(work.id, activeVer.version);
  const activeDownload = downloadState?.key === downloadKey ? downloadState : null;
  const desktopApp = isDesktopApp();
  const downloading = activeDownload?.phase === "downloading";
  const handleDownloadClick = () => {
    void downloadControllerRef.current?.download();
  };
  const handleRevealClick = () => {
    void downloadControllerRef.current?.reveal();
  };
  const authorAgent = activeVer.agentId
    ? agentMap.get(activeVer.agentId)
    : work.agentId
      ? agentMap.get(work.agentId)
      : undefined;
  const authorName =
    authorAgent?.displayName || activeVer.agentName || work.agentName || L("成员", "Member");
  const isVideo = activeVer.mimeType.startsWith("video/");
  const isHtmlPreview = work.kind === "html" && htmlMode === "preview";
  const isCompactEmbedded = Boolean(embedded && !windowExpanded);

  const selectFitMode = (next: WorkPreviewFitMode) => {
    setFitMode(next);
    setFitMenuOpen(false);
    setFitHintDismissed(false);
  };

  const fitOptions: Array<{ mode: WorkPreviewFitMode; label: string; sub: string; sepAfter?: boolean }> = [
    { mode: "auto", label: L("自动适配宽度", "Auto fit width"), sub: L("推荐", "Recommended"), sepAfter: true },
    { mode: "fit1280", label: L("适配桌面画布", "Fit desktop canvas"), sub: "1280px" },
    { mode: "fit1024", label: L("适配中等画布", "Fit medium canvas"), sub: "1024px" },
    { mode: "actual", label: L("原始尺寸", "Actual size"), sub: "100%" },
  ];

  const fitButtonLabel =
    htmlFit.scaled && fitMode === "auto"
      ? L(`适配 ${Math.round(htmlFit.scale * 100)}%`, `Fit ${Math.round(htmlFit.scale * 100)}%`)
      : htmlFit.label;

  const surfaceClassName = windowExpanded
    ? "work-detail is-window-fullscreen"
    : embedded
      ? "work-detail is-embedded"
      : "work-detail";

  const surfaceNode = (
    <section
      className={surfaceClassName}
      style={windowExpanded ? { top: desktopTopInset } : undefined}
      role={windowExpanded ? "dialog" : undefined}
      aria-label={windowExpanded ? L(`${work.title} · 整窗预览`, `${work.title} · Fullscreen`) : undefined}
    >
      <header className="work-detail-head">
        {!embedded && !windowExpanded && <div className="work-crumb">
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
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={() => void commitTitle()}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                (e.target as HTMLInputElement).blur();
              } else if (e.key === "Escape") {
                setTitleDraft(work.title);
                (e.target as HTMLInputElement).blur();
              }
            }}
            aria-label={L("作品标题", "Work title")}
            title={L("点击重命名作品", "Click to rename")}
          />
        </div>}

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
              onChange={(next) => {
                const version = Number(next);
                setSelectedVersion(version);
                onVersionChange?.(version);
              }}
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
                  onClick={() => {
                    setSelectedVersion(v.version);
                    onVersionChange?.(v.version);
                  }}
                  title={v.note ? `v${v.version} · ${v.note}` : L(`版本 v${v.version}`, `Version v${v.version}`)}
                >
                  v{v.version}
                </button>
              ))}
            </div>
          ) : (
            <span className="work-ver-pill">{fallbackRef && L("锁定 ", "Pinned ")}v{activeVer.version}</span>
          )}

          {work.kind === "html" && (
            <div className="seg seg-sm" role="tablist" aria-label={L("视图模式", "View mode")}>
              <button
                type="button"
                className={`seg-btn${htmlMode === "preview" ? " is-active" : ""}`}
                onClick={() => setHtmlMode("preview")}
                aria-label={L("预览", "Preview")}
                title={L("交互预览", "Interactive preview")}
              >
                <Eye size={13} />
                <span>{L("预览", "Preview")}</span>
              </button>
              <button
                type="button"
                className={`seg-btn${htmlMode === "source" ? " is-active" : ""}`}
                onClick={() => setHtmlMode("source")}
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
              className={`work-fit-btn${htmlFit.scaled ? " is-scaled" : ""}`}
              onClick={() => setFitMenuOpen((v) => !v)}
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

          {onQuoteWork && <button
            type="button"
            className="work-act-btn is-primary"
            aria-label={L("引用续聊", "Quote in chat")}
            onClick={() => {
              if (windowExpanded) setWindowExpanded(false);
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
          </button>}

          {allowWindowFullscreen && <button
            type="button"
            className={`icon-btn${windowExpanded ? " is-active" : ""}`}
            onClick={toggleWindowExpanded}
            title={windowExpanded ? L("退出整窗铺满（Esc）", "Exit fullscreen (Esc)") : L("铺满整个窗口预览", "Fullscreen")}
            aria-label={windowExpanded ? L("退出整窗铺满", "Exit fullscreen") : L("铺满整个窗口预览", "Fullscreen")}
            aria-pressed={windowExpanded}
          >
            {windowExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>}

          {!fallbackRef && canOpenDetached && (
            <button
              type="button"
              className="icon-btn"
              onClick={handleOpenDetached}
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
              onClick={handleDownloadClick}
              disabled={downloading}
              aria-busy={downloading}
              title={downloading ? L("正在保存…", "Saving…") : L(`下载 ${activeVer.fileName}`, `Download ${activeVer.fileName}`)}
              aria-label={L("下载作品", "Download work")}
            >
              {downloading ? (
                <WorkingIndicator tone="inherit" size={14} />
              ) : (
                <Download size={14} />
              )}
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
          {!embedded && !windowExpanded && <button
            type="button"
            className="work-act-btn is-danger"
            onClick={() => void handleDelete()}
            onBlur={() => setConfirmDelete(false)}
            title={L("删除作品及全部历史版本", "Delete work and all versions")}
          >
            <Trash2 size={13} />
            {confirmDelete && <span>{L("确认删除", "Confirm delete")}</span>}
          </button>}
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
              <button type="button" className="work-act-btn" onClick={handleDownloadClick}>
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
                onClick={handleRevealClick}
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

      {!embedded && !windowExpanded && <div className="work-meta-strip">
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
      </div>}

      <div className="work-detail-stage-wrap">
        <div
          ref={stageRef}
          className={`work-detail-stage${isHtmlPreview && htmlFit.scaled ? " is-fit-canvas" : ""}`}
        >
          {isHtmlPreview && (
            shouldProbeHtml && textLoading && textContent === null ? (
              <div className="works-empty" role="status">
                <p>{L("正在加载作品…", "Loading work…")}</p>
              </div>
            ) : (
              <div
                className={
                  htmlFit.scaled && htmlFit.scaledWidth && htmlFit.scaledHeight
                    ? "work-fit-frame-wrap"
                    : "work-fit-frame-plain"
                }
                style={
                  htmlFit.scaled && htmlFit.scaledWidth && htmlFit.scaledHeight
                    ? { width: htmlFit.scaledWidth, height: htmlFit.scaledHeight }
                    : undefined
                }
              >
                <iframe
                  ref={htmlIframeRef}
                  key={`${work.id}-${activeVer.version}`}
                  src={htmlPreviewSrcDoc === null ? rawUrl : undefined}
                  srcDoc={htmlPreviewSrcDoc ?? undefined}
                  title={work.title}
                  className="work-detail-iframe"
                  style={
                    htmlFit.scaled && htmlFit.virtualWidth && htmlFit.virtualHeight
                      ? {
                          width: htmlFit.virtualWidth,
                          height: htmlFit.virtualHeight,
                          transform: `scale(${htmlFit.scale})`,
                        }
                      : undefined
                  }
                  sandbox="allow-scripts allow-downloads"
                  allowFullScreen
                  allow="fullscreen *"
                />
              </div>
            )
          )}

        {work.kind === "html" && htmlMode === "source" && (
          <pre className="work-detail-code">
            {textLoading ? L("正在读取源码…", "Loading source…") : textContent ?? ""}
          </pre>
        )}

        {work.kind === "image" && (
          <div className="work-detail-image-wrap">
            <img
              src={rawUrl}
              onError={fallbackRef ? () => setError(L("图片加载失败", "Image failed to load")) : undefined}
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

        {(docKind === "text" || docKind === "markdown") && (
          textLoading ? (
            <div className="works-empty">
              <p>{L("正在读取文档内容…", "Loading document…")}</p>
            </div>
          ) : docKind === "markdown" ? (
            <div className="work-detail-doc">
              <MarkdownContent
                content={textContent ?? ""}
                topicId={work.topicId || ""}
                disableMentions
              />
            </div>
          ) : (
            <pre className="work-detail-code">{textContent ?? ""}</pre>
          )
        )}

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
                  if (windowExpanded) setWindowExpanded(false);
                  onOpenPreviewPlugins(activeVer.fileName);
                }}
              >
                {L("打开预览插件设置", "Preview plugin settings")}
              </button>
            )}
            {desktopApp ? (
              <button type="button" className="work-act-btn" disabled={downloading} onClick={handleDownloadClick}>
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
                    <div style={{ fontWeight: 600, color: "var(--ink-strong)" }}>
                      {work.title}
                    </div>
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

        {allowWindowFullscreen && isHtmlPreview && htmlFit.showQuietHint && !fitHintDismissed && (
          <div className="work-fit-hint" role="status" aria-live="polite">
            <span className="work-fit-hint-text">
              {htmlFit.showQuietHint === "auto-scaled"
                ? L(
                    `已按 ${Math.round(htmlFit.scale * 100)}% 适配宽屏作品`,
                    `Fitted wide preview to ${Math.round(htmlFit.scale * 100)}%`,
                  )
                : L("内容宽于当前栏宽", "Content is wider than this pane")}
            </span>
            {htmlFit.showQuietHint === "auto-scaled" ? (
              <>
                <button
                  type="button"
                  className="work-fit-hint-btn is-accent"
                  onClick={toggleWindowExpanded}
                >
                  {L("铺满整窗看 100%", "Fullscreen at 100%")}
                </button>
                <button
                  type="button"
                  className="work-fit-hint-btn"
                  onClick={() => selectFitMode("actual")}
                >
                  {L("切回 100%", "Actual size")}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="work-fit-hint-btn is-accent"
                  onClick={() => selectFitMode("auto")}
                >
                  {L("适配当前栏宽", "Fit width")}
                </button>
                <button
                  type="button"
                  className="work-fit-hint-btn"
                  onClick={toggleWindowExpanded}
                >
                  {L("铺满整窗", "Fullscreen")}
                </button>
              </>
            )}
            <button
              type="button"
              className="work-fit-hint-close"
              onClick={() => setFitHintDismissed(true)}
              aria-label={L("收起适配提示", "Dismiss fit notice")}
              title={L("收起提示", "Dismiss")}
            >
              <X size={12} />
            </button>
          </div>
        )}
      </div>

      {fitMenuOpen &&
        fitMenuPos &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={fitMenuRef}
            className="work-fit-menu"
            role="menu"
            aria-label={L("选择预览缩放比例", "Choose preview scale")}
            style={{ top: fitMenuPos.top, left: fitMenuPos.left }}
          >
            {fitOptions.map((opt) => (
              <div key={opt.mode}>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={fitMode === opt.mode}
                  className={`work-fit-menu-item${fitMode === opt.mode ? " is-active" : ""}`}
                  onClick={() => selectFitMode(opt.mode)}
                >
                  <span className="work-fit-menu-label">{opt.label}</span>
                  <span className="work-fit-menu-sub">{opt.sub}</span>
                </button>
                {opt.sepAfter && <div className="work-fit-menu-sep" aria-hidden="true" />}
              </div>
            ))}
          </div>,
          document.body,
        )}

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

  if (windowExpanded && typeof document !== "undefined") {
    return createPortal(surfaceNode, document.body);
  }
  return surfaceNode;
}

export function WorkMediaIcon({ mimeType }: { mimeType?: string }) {
  return mimeType?.startsWith("video/") ? <Film size={20} /> : <Music size={20} />;
}

export function WorkRecovery({ fallbackRef, onReturn, onFeedback, onRetry }: {
  fallbackRef?: WorkCardRef;
  onReturn?: () => void;
  onFeedback?: () => void;
  onRetry: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return <>
    {fallbackRef && <p>{fallbackRef.title} · {getWorkKindLabel(fallbackRef.kind, resolvedLocale)}{fallbackRef.agentName && " · " + fallbackRef.agentName} · v{fallbackRef.version}</p>}
    {fallbackRef && <p>{L("已锁定发卡时的版本，不会自动打开最新版。", "This card is pinned to the original version and won’t open the latest version automatically.")}</p>}
    <div className={fallbackRef ? "approval-recovery" : undefined}>
      <button type="button" className="work-act-btn" onClick={onRetry}>
        {L("重试", "Retry")}
      </button>
      {onReturn && <button type="button" className={onFeedback ? "work-act-btn is-primary" : "work-act-btn"} onClick={onFeedback ?? onReturn}>
        {onFeedback ? L("返回原卡反馈补稿", "Request a replacement") : L("返回原卡", "Back to card")}
      </button>}
    </div>
  </>;
}
