import { SaveWorkButton } from "./SaveWork";
import {
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  FolderOpen,
  FolderSearch,
  Globe,
  Image as ImageIcon,
  Link2,
  MessageSquareQuote,
} from "lucide-react";
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { topicFileRawUrl, type Locale, type Project } from "../lib/api";
import { tr, useI18n } from "../lib/i18n";
import { copyImageUrlToClipboard } from "../lib/messageCopy";
import { formatLinkHeaderLabel } from "../lib/externalLink";
import { downloadHrefFor, openExternalLink, openQuickBrowserLink, openTarget, supportsDesktopQuickBrowser, parseSafeExternalURL } from "../lib/openRouter";
import {
  classifyFileRefMediaKind,
  detectFallbackHostOS,
  getRevealActionLabel,
  matchProjectRelativePath,
  normalizeHostOS,
  parseLocalFileRef,
  type HostOSKind,
} from "../lib/fileRef";
import "./FileContextMenu.css";

export interface FileContextTarget {
  fileRef: string;
  label?: string;
  isDir?: boolean;
  imageSrc?: string;
  downloadUrl?: string;
  quoteRef?: string;
  hideOpenInTab?: boolean;
  onOpenLightbox?: () => void;
}

export interface LinkContextTarget {
  url: string;
  label?: string;
  imageSrc?: string;
  onOpenLightbox?: () => void;
}

type MenuState =
  | { kind: "file"; x: number; y: number; target: FileContextTarget }
  | { kind: "link"; x: number; y: number; target: LinkContextTarget };

export interface FileActionsContextValue {
  topicId: string;
  hostOS: HostOSKind;
  revealLabel: string;
  openContextMenu: (e: React.MouseEvent, target: FileContextTarget) => void;
  openLinkContextMenu: (e: React.MouseEvent, target: LinkContextTarget) => void;
  openExternalURL: (url: string) => Promise<void>;
  openInTab: (fileRef: string) => void;
  revealInFileManager: (fileRef: string) => Promise<void>;
  openInDefaultApp: (fileRef: string) => Promise<void>;
  revealInFileTree: (fileRef: string) => boolean;
  canRevealInFileTree: (fileRef: string) => boolean;
  quoteFile: (fileRef: string, overrideQuote?: string) => void;
  copyPath: (fileRef: string, mode: "full" | "relative") => Promise<void>;
}

const FileActionsContext = createContext<FileActionsContextValue | null>(null);

export function useFileActions(): FileActionsContextValue | null {
  return useContext(FileActionsContext);
}

interface FileActionProviderProps {
  topicId: string;
  projects: Project[];
  hostOS?: string;
  onOpenFileTab: (fileRef: string) => void;
  onQuoteFile: (refText: string) => void;
  onRevealInFileTree: (absPath: string) => void;
  children: React.ReactNode;
}

function formatActionError(err: unknown, fallback: string, locale?: Locale): string {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (!msg) return fallback;
  if (/not found/i.test(msg)) {
    return tr("找不到该文件（可能已被移动或删除）", "File not found (it may have been moved or deleted)", locale);
  }
  if (/only available on localhost/i.test(msg)) {
    return tr("仅限本机访问时打开本地文件管理器", "Local file manager can only be opened on localhost", locale);
  }
  if (/executable files cannot be launched/i.test(msg)) {
    return tr("出于安全限制，可执行文件请通过文件管理器查看", "For security, open executable files via your file manager", locale);
  }
  return msg;
}

export function FileActionProvider({
  topicId,
  projects,
  hostOS: hostOSProp,
  onOpenFileTab,
  onQuoteFile,
  onRevealInFileTree,
  children,
}: FileActionProviderProps) {
  const { L, isEn, resolvedLocale } = useI18n();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [toast, setToast] = useState<{ text: string; isError?: boolean } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const toastTimerRef = useRef<number | null>(null);

  const hostOS = useMemo(
    () => (hostOSProp ? normalizeHostOS(hostOSProp) : detectFallbackHostOS()),
    [hostOSProp],
  );
  const revealLabel = useMemo(
    () =>
      isEn
        ? hostOS === "darwin"
          ? "Reveal in Finder"
          : hostOS === "windows"
            ? "Show in File Explorer"
            : "Show in File Manager"
        : getRevealActionLabel(hostOS),
    [hostOS, isEn],
  );

  const showToast = useCallback((text: string, isError = false) => {
    setToast({ text, isError });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, isError ? 3200 : 1800);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Close context menu when switching topics.
  useEffect(() => {
    setMenu(null);
  }, [topicId]);

  const closeMenu = useCallback(() => setMenu(null), []);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return;
      setMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setMenu(null);
      }
    };
    const onDismiss = () => setMenu(null);
    document.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onDismiss, true);
    window.addEventListener("blur", onDismiss);
    window.addEventListener("resize", onDismiss);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onDismiss, true);
      window.removeEventListener("blur", onDismiss);
      window.removeEventListener("resize", onDismiss);
    };
  }, [menu]);

  useLayoutEffect(() => {
    if (!menu) {
      setMenuPos(null);
      return;
    }
    const el = menuRef.current;
    const pad = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = el?.offsetWidth ?? 220;
    const height = el?.offsetHeight ?? 240;
    const left = Math.max(pad, Math.min(menu.x, vw - width - pad));
    const top = Math.max(pad, Math.min(menu.y, vh - height - pad));
    setMenuPos({ left, top });
  }, [menu]);

  const openContextMenu = useCallback((e: React.MouseEvent, target: FileContextTarget) => {
    if (!target.fileRef?.trim()) return;
    e.preventDefault();
    e.stopPropagation();
    setMenu({ kind: "file", x: e.clientX, y: e.clientY, target });
  }, []);

  const openLinkContextMenu = useCallback((e: React.MouseEvent, target: LinkContextTarget) => {
    if (!target.url?.trim()) return;
    e.preventDefault();
    e.stopPropagation();
    setMenu({ kind: "link", x: e.clientX, y: e.clientY, target });
  }, []);

  const openExternalURL = useCallback(async (url: string) => {
    await openExternalLink(url);
  }, []);

  const canRevealInFileTree = useCallback(
    (fileRef: string) => Boolean(matchProjectRelativePath(fileRef, projects)),
    [projects],
  );

  const revealInFileTree = useCallback(
    (fileRef: string) => {
      const matched = matchProjectRelativePath(fileRef, projects);
      if (!matched) return false;
      onRevealInFileTree(matched.absPath);
      return true;
    },
    [projects, onRevealInFileTree],
  );

  const revealInFileManager = useCallback(
    async (fileRef: string) => {
      const fallback = tr(`无法${revealLabel}`, `Unable to ${revealLabel.toLowerCase()}`, resolvedLocale);
      try {
        const ok = await openTarget({ kind: "file", topicId, fileRef }, "reveal");
        if (!ok) showToast(fallback, true);
      } catch (err) {
        showToast(formatActionError(err, fallback, resolvedLocale), true);
      }
    },
    [topicId, revealLabel, resolvedLocale, showToast],
  );

  const openInDefaultApp = useCallback(
    async (fileRef: string) => {
      const fallback = tr("无法用默认应用打开", "Unable to open in default app", resolvedLocale);
      try {
        const ok = await openTarget({ kind: "file", topicId, fileRef }, "external");
        if (!ok) showToast(fallback, true);
      } catch (err) {
        showToast(formatActionError(err, fallback, resolvedLocale), true);
      }
    },
    [topicId, resolvedLocale, showToast],
  );

  const copyPath = useCallback(
    async (fileRef: string, mode: "full" | "relative") => {
      const parsed = parseLocalFileRef(fileRef);
      const matched = matchProjectRelativePath(fileRef, projects);
      const text =
        mode === "relative"
          ? matched?.relPath || parsed.path
          : matched?.absPath || parsed.path;
      try {
        await navigator.clipboard?.writeText(text);
        showToast(
          mode === "relative"
            ? tr("已复制相对路径", "Relative path copied", resolvedLocale)
            : tr("已复制路径", "Path copied", resolvedLocale),
        );
      } catch {
        showToast(tr("复制失败", "Copy failed", resolvedLocale), true);
      }
    },
    [projects, resolvedLocale, showToast],
  );

  const quoteFile = useCallback(
    (fileRef: string, overrideQuote?: string) => {
      if (overrideQuote) {
        onQuoteFile(overrideQuote);
        return;
      }
      const parsed = parseLocalFileRef(fileRef);
      const matched = matchProjectRelativePath(fileRef, projects);
      const lineSuffix =
        parsed.startLine && parsed.startLine > 0
          ? parsed.endLine && parsed.endLine > parsed.startLine
            ? `:${parsed.startLine}-${parsed.endLine}`
            : `:${parsed.startLine}`
          : "";
      if (matched) {
        const refBody = matched.relPath
          ? `${matched.project.name}/${matched.relPath}${parsed.isDirHint ? "/" : ""}${lineSuffix}`
          : `${matched.project.name}/`;
        onQuoteFile(`\`${refBody}\``);
      } else {
        onQuoteFile(`\`${parsed.displayPath}\``);
      }
    },
    [projects, onQuoteFile],
  );

  const ctxValue = useMemo<FileActionsContextValue>(
    () => ({
      topicId,
      hostOS,
      revealLabel,
      openContextMenu,
      openLinkContextMenu,
      openExternalURL,
      openInTab: onOpenFileTab,
      revealInFileManager,
      openInDefaultApp,
      revealInFileTree,
      canRevealInFileTree,
      quoteFile,
      copyPath,
    }),
    [
      topicId,
      hostOS,
      revealLabel,
      openContextMenu,
      openLinkContextMenu,
      openExternalURL,
      onOpenFileTab,
      revealInFileManager,
      openInDefaultApp,
      revealInFileTree,
      canRevealInFileTree,
      quoteFile,
      copyPath,
    ],
  );

  const renderedMenu = useMemo(() => {
    if (!menu) return null;

    if (menu.kind === "link") {
      const { target } = menu;
      const parsed = parseSafeExternalURL(target.url);
      const isWeb = !parsed || parsed.scheme === "http" || parsed.scheme === "https";
      const headerLabel = target.imageSrc
        ? target.label?.trim() || formatLinkHeaderLabel(target.url)
        : formatLinkHeaderLabel(target.url);
      const trimmedLabel = (target.label ?? "").trim();
      const imageDownload = target.imageSrc && downloadHrefFor({ kind: "url", url: target.imageSrc });
      const showCopyText = Boolean(!target.imageSrc && trimmedLabel && trimmedLabel !== target.url);

      return (
        <div
          ref={menuRef}
          className="file-ctx-menu"
          role="menu"
          aria-label={headerLabel}
          style={{
            left: menuPos?.left ?? menu.x,
            top: menuPos?.top ?? menu.y,
            visibility: menuPos ? "visible" : "hidden",
          }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="file-ctx-head" title={target.url}>
            {headerLabel}
          </div>

          <div className="file-ctx-group">
            {target.onOpenLightbox && (
              <button
                type="button"
                role="menuitem"
                className="file-ctx-item"
                onClick={() => {
                  closeMenu();
                  target.onOpenLightbox?.();
                }}
              >
                <Eye size={14} className="file-ctx-ico" />
                <span>{L("放大预览", "Zoom preview")}</span>
              </button>
            )}

            {parsed && isWeb && supportsDesktopQuickBrowser() && !target.imageSrc && (
              <button
                type="button"
                role="menuitem"
                className="file-ctx-item"
                onClick={() => {
                  closeMenu();
                  void openQuickBrowserLink(parsed.url);
                }}
              >
                <Globe size={14} className="file-ctx-ico" />
                <span>{L("在猫咖预览窗中打开", "Open in quick preview")}</span>
              </button>
            )}

            {parsed && (
              <button
                type="button"
                role="menuitem"
                className="file-ctx-item"
                onClick={() => {
                  closeMenu();
                  void openExternalURL(parsed.url);
                }}
              >
                {isWeb && !supportsDesktopQuickBrowser() ? (
                  <Globe size={14} className="file-ctx-ico" />
                ) : (
                  <ExternalLink size={14} className="file-ctx-ico" />
                )}
                <span>
                  {target.imageSrc
                    ? L("在浏览器中打开图片", "Open image in browser")
                    : isWeb
                      ? L("在默认浏览器中打开", "Open in default browser")
                      : L("在外部应用中打开", "Open in external app")}
                </span>
              </button>
            )}
          </div>

          <div className="file-ctx-sep" role="separator" />

          <div className="file-ctx-group">
            {target.imageSrc && <SaveWorkButton className="file-ctx-item" close={closeMenu} source={{ src: target.imageSrc, name: trimmedLabel || L("图片", "Image") }} />}
            {target.imageSrc && typeof ClipboardItem !== "undefined" && (
              <button
                type="button"
                role="menuitem"
                className="file-ctx-item"
                onClick={() => {
                  const imgSrc = target.imageSrc!;
                  closeMenu();
                  void copyImageUrlToClipboard(imgSrc)
                    .then((ok) => {
                      showToast(
                        ok ? L("已复制图片", "Image copied") : L("复制图片失败", "Failed to copy image"),
                        !ok,
                      );
                    })
                    .catch(() => showToast(L("复制图片失败", "Failed to copy image"), true));
                }}
              >
                <ImageIcon size={14} className="file-ctx-ico" />
                <span>{L("复制图片", "Copy image")}</span>
              </button>
            )}

            <button
              type="button"
              role="menuitem"
              className="file-ctx-item"
              onClick={() => {
                closeMenu();
                void navigator.clipboard
                  ?.writeText(target.url)
                  .then(() =>
                    showToast(
                      target.imageSrc
                        ? L("已复制图片链接", "Image link copied")
                        : L("已复制链接", "Link copied"),
                    ),
                  )
                  .catch(() => showToast(L("复制失败", "Copy failed"), true));
              }}
            >
              <Link2 size={14} className="file-ctx-ico" />
              <span>{target.imageSrc ? L("复制图片链接", "Copy image link") : L("复制链接", "Copy link")}</span>
            </button>

            {showCopyText && (
              <button
                type="button"
                role="menuitem"
                className="file-ctx-item"
                onClick={() => {
                  closeMenu();
                  void navigator.clipboard
                    ?.writeText(trimmedLabel)
                    .then(() => showToast(L("已复制链接文字", "Link text copied")))
                    .catch(() => showToast(L("复制失败", "Copy failed"), true));
                }}
              >
                <Copy size={14} className="file-ctx-ico" />
                <span>{L("复制链接文字", "Copy link text")}</span>
              </button>
            )}

            {imageDownload && (
              <a
                href={imageDownload}
                download={target.label || "image"}
                target="_blank"
                rel="noopener noreferrer"
                role="menuitem"
                className="file-ctx-item"
                onClick={() => closeMenu()}
              >
                <Download size={14} className="file-ctx-ico" />
                <span>{L("下载图片", "Download image")}</span>
              </a>
            )}
          </div>
        </div>
      );
    }

    const { target } = menu;
    const parsed = parseLocalFileRef(target.fileRef);
    const matched = matchProjectRelativePath(target.fileRef, projects);
    const mediaKind = classifyFileRefMediaKind(target.fileRef);
    const isDir = target.isDir ?? parsed.isDirHint;
    const isImage = Boolean(target.imageSrc) || mediaKind === "image";
    const fullPathText = matched?.absPath || parsed.path;
    const relPathText = matched?.relPath || "";
    const showCopyRelative = Boolean(relPathText && relPathText !== fullPathText);
    const downloadHref = downloadHrefFor({
      kind: "file", topicId, fileRef: target.fileRef, isDir, downloadUrl: target.downloadUrl,
    });
    const effectiveImageSrc =
      target.imageSrc || (isImage && !isDir ? topicFileRawUrl(topicId, target.fileRef) : undefined);

    return (
      <div
        ref={menuRef}
        className="file-ctx-menu"
        role="menu"
        aria-label={target.label || parsed.basename}
        style={{
          left: menuPos?.left ?? menu.x,
          top: menuPos?.top ?? menu.y,
          visibility: menuPos ? "visible" : "hidden",
        }}
        onContextMenu={(e) => e.preventDefault()}
      >
        <div className="file-ctx-head" title={fullPathText}>
          {target.label || parsed.basename}
        </div>

        <div className="file-ctx-group">
          {target.onOpenLightbox && (
            <button
              type="button"
              role="menuitem"
              className="file-ctx-item"
              onClick={() => {
                closeMenu();
                target.onOpenLightbox?.();
              }}
            >
              <Eye size={14} className="file-ctx-ico" />
              <span>{L("放大预览", "Zoom preview")}</span>
            </button>
          )}

          {!target.hideOpenInTab && (
            <button
              type="button"
              role="menuitem"
              className="file-ctx-item"
              onClick={() => {
                closeMenu();
                onOpenFileTab(target.fileRef);
              }}
            >
              <FileCode2 size={14} className="file-ctx-ico" />
              <span>{isDir ? L("打开目录视图", "Open folder view") : L("在标签页中打开", "Open in tab")}</span>
            </button>
          )}

          {matched && (
            <button
              type="button"
              role="menuitem"
              className="file-ctx-item"
              onClick={() => {
                closeMenu();
                onRevealInFileTree(matched.absPath);
              }}
            >
              <FolderSearch size={14} className="file-ctx-ico" />
              <span>{L("在文件树中定位", "Reveal in file tree")}</span>
            </button>
          )}

          <button
            type="button"
            role="menuitem"
            className="file-ctx-item"
            onClick={() => {
              closeMenu();
              void revealInFileManager(target.fileRef);
            }}
          >
            <FolderOpen size={14} className="file-ctx-ico" />
            <span>{revealLabel}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="file-ctx-item"
            onClick={() => {
              closeMenu();
              void openInDefaultApp(target.fileRef);
            }}
          >
            <ExternalLink size={14} className="file-ctx-ico" />
            <span>{L("用默认应用打开", "Open in default app")}</span>
          </button>
        </div>

        <div className="file-ctx-sep" role="separator" />

        <div className="file-ctx-group">
          <button
            type="button"
            role="menuitem"
            className="file-ctx-item"
            onClick={() => {
              closeMenu();
              quoteFile(target.fileRef, target.quoteRef);
            }}
          >
            <MessageSquareQuote size={14} className="file-ctx-ico" />
            <span>{L("引用到输入框", "Quote in composer")}</span>
          </button>

          {isImage && effectiveImageSrc && <SaveWorkButton className="file-ctx-item" close={closeMenu} source={{ src: effectiveImageSrc, name: target.label || target.fileRef }} />}
          {isImage && effectiveImageSrc && typeof ClipboardItem !== "undefined" && (
            <button
              type="button"
              role="menuitem"
              className="file-ctx-item"
              onClick={() => {
                const imgSrc = effectiveImageSrc;
                closeMenu();
                void copyImageUrlToClipboard(imgSrc)
                  .then((ok) => {
                    showToast(
                      ok ? L("已复制图片", "Image copied") : L("复制图片失败", "Failed to copy image"),
                      !ok,
                    );
                  })
                  .catch(() => showToast(L("复制图片失败", "Failed to copy image"), true));
              }}
            >
              <ImageIcon size={14} className="file-ctx-ico" />
              <span>{L("复制图片", "Copy image")}</span>
            </button>
          )}

          <button
            type="button"
            role="menuitem"
            className="file-ctx-item"
            onClick={() => {
              closeMenu();
              void copyPath(target.fileRef, "full");
            }}
          >
            <Copy size={14} className="file-ctx-ico" />
            <span>{L("复制路径", "Copy path")}</span>
          </button>

          {showCopyRelative && (
            <button
              type="button"
              role="menuitem"
              className="file-ctx-item"
              onClick={() => {
                closeMenu();
                void copyPath(target.fileRef, "relative");
              }}
            >
              <Copy size={14} className="file-ctx-ico" />
              <span>{L("复制相对路径", "Copy relative path")}</span>
            </button>
          )}

          {downloadHref && (
            <a
              href={downloadHref}
              download={target.label || parsed.basename}
              role="menuitem"
              className="file-ctx-item"
              onClick={() => closeMenu()}
            >
              <Download size={14} className="file-ctx-ico" />
              <span>{isImage ? L("下载图片", "Download image") : L("下载文件", "Download")}</span>
            </a>
          )}
        </div>
      </div>
    );
  }, [
    menu,
    menuPos,
    projects,
    topicId,
    revealLabel,
    L,
    closeMenu,
    onOpenFileTab,
    openExternalURL,
    onRevealInFileTree,
    revealInFileManager,
    openInDefaultApp,
    quoteFile,
    copyPath,
    showToast,
  ]);

  return (
    <FileActionsContext.Provider value={ctxValue}>
      {children}
      {renderedMenu && createPortal(renderedMenu, document.body)}
      {toast &&
        createPortal(
          <div className={`file-ctx-toast${toast.isError ? " is-error" : ""}`} role="status">
            {toast.text}
          </div>,
          document.body,
        )}
    </FileActionsContext.Provider>
  );
}
