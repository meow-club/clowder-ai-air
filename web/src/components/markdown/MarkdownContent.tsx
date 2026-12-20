import "katex/dist/katex.min.css";
import {
  AlertCircle,
  AlertTriangle,
  Bell,
  FileText,
  Film,
  Flame,
  Folder,
  Globe,
  Hash,
  Image as ImageIcon,
  Info,
  Layers,
  Lightbulb,
  MessageCircle,
  Music,
  Users,
} from "lucide-react";
import React, {
  Children,
  createContext,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import type { Agent, Work } from "../../lib/api";
import {
  buildMentionAliasTable,
  findInlineTokensInText,
  GROUP_DISPLAY_LABELS,
  MODE_DISPLAY_LABELS,
  type MentionAliasEntry,
} from "../../lib/composerHighlight";
import {
  buildLoopDeepLink,
  formatLoopChipFallbackLabel,
  parseLoopDeepLink,
} from "../../lib/loopLink";
import {
  buildTopicDeepLink,
  extractReferencedTopicIdsFromText,
  formatTopicChipFallbackLabel,
  parseTopicDeepLink,
} from "../../lib/topicLink";
import { parseWorkTokenRef } from "../../lib/works";
import {
  classifyFileRefMediaKind,
  classifyMarkdownHref,
  markdownUrlTransform,
  parseLocalFileRef,
  rehypeNormalizeLocalFileHrefs,
  resolveRelativeFileRef,
  type LocalFileMediaKind,
} from "../../lib/fileRef";
import { resolveMarkdownImageSrc, type LightboxImageItem } from "../../lib/topicImages";
import { useI18n } from "../../lib/i18n";
import { useUIStyle } from "../../lib/uiStyle";
import { AVATAR_SIZE, AgentAvatar } from "../AgentAvatar";
import { useFileActions, type FileActionsContextValue } from "../FileContextMenu";
import { useTopicLinkContext } from "../TopicLinkContext";
import type { OpenWork } from "../MessageWorkCard";
import { RelayImage } from "../RelayImage";
import { relayClient } from "../../lib/relayClient";
import { CodeBlock } from "./CodeBlock";
import { ImageLightbox } from "./FilePreviewModal";
import {
  findAnchorTargetInRoot,
  isMediaOnlyHastElement,
  rehypeGithubHeadingSlugs,
  resolveImageSrcSet,
  type HastLikeNode,
} from "./githubCompat";
import { HtmlVisualFrame } from "./HtmlVisualFrame";
import { TableBlock } from "./TableBlock";
import { parseCodePathRef, preprocessMarkdown } from "./preprocess";
import { remarkAutolinkBoundary } from "./remarkAutolinkBoundary";

export interface MarkdownContentProps {
  content: string;
  topicId?: string;
  basePath?: string;
  agents?: Agent[];
  works?: readonly Work[];
  streaming?: boolean;
  compact?: boolean;
  disableMentions?: boolean;
  onOpenFile?: (fileRef: string) => void;
  onOpenWork?: OpenWork;
  onFillComposer?: (text: string) => void;
  onSendPrompt?: (text: string) => void;
  onOpenLightbox?: (img: LightboxImageItem) => void;
}

// Allow safe rich HTML elements (details/summary/kbd/mark/sub/sup/task checkbox/video) and math classes
// before rehype-katex transforms math nodes into KaTeX DOM.
// `clobberPrefix: ""` prevents double-prefixing GFM footnote IDs (`user-content-user-content-fn-*`)
// since remark-rehype already prefixes footnote IDs and anchor lookups are scoped to `.md-root`.
const sanitizeSchema = {
  ...defaultSchema,
  clobberPrefix: "",
  tagNames: [
    ...(defaultSchema.tagNames ?? []),
    "details",
    "summary",
    "kbd",
    "mark",
    "sub",
    "sup",
    "ins",
    "del",
    "video",
  ],
  protocols: {
    ...defaultSchema.protocols,
    href: ["http", "https", "mailto", "file", "clowder"],
    src: ["http", "https", "file", "data"],
    poster: ["http", "https", "file", "data"],
  },
  attributes: {
    ...defaultSchema.attributes,
    code: [
      ...(defaultSchema.attributes?.code ?? []),
      ["className", /^(language-.+|math-inline|math-display)$/],
    ],
    span: [
      ...(defaultSchema.attributes?.span ?? []),
      ["className", /^(math|math-inline|math-display)$/],
    ],
    div: [
      ...(defaultSchema.attributes?.div ?? []),
      ["className", /^(math|math-inline|math-display)$/],
    ],
    details: ["open"],
    input: ["type", "checked", "disabled"],
    video: [
      "src",
      "poster",
      "controls",
      "loop",
      "muted",
      "playsInline",
      "preload",
      "width",
      "height",
    ],
  },
};

type AlertKind = "note" | "tip" | "important" | "warning" | "caution";

const ALERT_ICONS: Record<AlertKind, typeof Info> = {
  note: Info,
  tip: Lightbulb,
  important: AlertCircle,
  warning: AlertTriangle,
  caution: Flame,
};

function getAlertLabel(kind: AlertKind, L: <T = string>(zh: T, en: T) => T): string {
  switch (kind) {
    case "note":
      return L("说明", "Note");
    case "tip":
      return L("提示", "Tip");
    case "important":
      return L("重要", "Important");
    case "warning":
      return L("注意", "Warning");
    case "caution":
      return L("警告", "Caution");
  }
}

const ALERT_MARKER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:\n|$)/i;

function extractGitHubAlert(children: ReactNode): { kind: AlertKind; body: ReactNode } | null {
  const arr = Children.toArray(children).filter(
    (c) => !(typeof c === "string" && c.trim() === ""),
  );
  if (arr.length === 0) return null;
  const first = arr[0];
  if (!isValidElement<{ children?: ReactNode }>(first)) {
    return null;
  }
  const pChildren = Children.toArray(first.props.children);
  if (pChildren.length === 0 || typeof pChildren[0] !== "string") {
    return null;
  }
  const match = pChildren[0].match(ALERT_MARKER_RE);
  if (!match) return null;

  const kind = match[1].toLowerCase() as AlertKind;
  const remainderFirstText = pChildren[0].slice(match[0].length);
  const newPChildren: ReactNode[] = [];
  if (remainderFirstText) newPChildren.push(remainderFirstText);
  for (let i = 1; i < pChildren.length; i++) {
    newPChildren.push(pChildren[i]);
  }
  // Drop leading <br> left after "[!NOTE]\n"
  if (newPChildren.length > 0 && isValidElement(newPChildren[0]) && newPChildren[0].type === "br") {
    newPChildren.shift();
  }

  const nextNodes: ReactNode[] = [];
  if (newPChildren.length > 0) {
    nextNodes.push(React.cloneElement(first, { key: "alert-p0" }, ...newPChildren));
  }
  for (let i = 1; i < arr.length; i++) {
    nextNodes.push(arr[i]);
  }
  return { kind, body: nextNodes };
}

function WorkRefKindIcon({ work }: { work?: Work }) {
  if (!work) return <Layers size={11.5} className="md-work-ref-icon" />;
  if (work.kind === "html") return <Globe size={11.5} className="md-work-ref-icon" />;
  if (work.kind === "image") return <ImageIcon size={11.5} className="md-work-ref-icon" />;
  if (work.kind === "doc") return <FileText size={11.5} className="md-work-ref-icon" />;
  if (work.kind === "media") {
    return work.latest?.mimeType.startsWith("audio/") ? (
      <Music size={11.5} className="md-work-ref-icon" />
    ) : (
      <Film size={11.5} className="md-work-ref-icon" />
    );
  }
  return <Layers size={11.5} className="md-work-ref-icon" />;
}
function FileRefKindIcon({ kind }: { kind: LocalFileMediaKind }) {
  switch (kind) {
    case "image":
      return <ImageIcon size={11.5} className="md-file-ref-icon" />;
    case "video":
      return <Film size={11.5} className="md-file-ref-icon" />;
    case "audio":
      return <Music size={11.5} className="md-file-ref-icon" />;
    case "dir":
      return <Folder size={11.5} className="md-file-ref-icon" />;
    default:
      return <FileText size={11.5} className="md-file-ref-icon" />;
  }
}

function renderTopicRefChip(
  topicId: string,
  fallbackLabel: string | undefined,
  ctx: MarkdownRenderContext,
  key?: string,
) {
  const resolved = ctx.topicTitles.get(topicId)?.trim();
  const cleanFallback =
    fallbackLabel && !parseTopicDeepLink(fallbackLabel) ? fallbackLabel.trim() : "";
  const cleanId = topicId.trim();
  const defaultFallback = ctx.isEn
    ? `Topic ${cleanId.length > 10 ? cleanId.slice(0, 8) : cleanId || "?"}`
    : formatTopicChipFallbackLabel(topicId);
  const label = resolved || cleanFallback || defaultFallback;
  const deepLink = buildTopicDeepLink(topicId);
  const titleText = ctx.onSelectTopic
    ? ctx.L(`打开话题「${label}」(${deepLink})`, `Open topic “${label}” (${deepLink})`)
    : ctx.L(`话题「${label}」(${deepLink})`, `Topic “${label}” (${deepLink})`);

  if (ctx.onSelectTopic) {
    return (
      <button
        key={key}
        type="button"
        className="md-topic-ref"
        title={titleText}
        onClick={() => ctx.onSelectTopic?.(topicId)}
        onContextMenu={(e) => {
          ctx.fileActions?.openLinkContextMenu(e, {
            url: deepLink,
            label,
          });
        }}
      >
        <MessageCircle size={12} className="md-topic-ref-icon" />
        <span className="md-topic-ref-label">{label}</span>
      </button>
    );
  }

  return (
    <span key={key} className="md-topic-ref is-static" title={titleText}>
      <MessageCircle size={12} className="md-topic-ref-icon" />
      <span className="md-topic-ref-label">{label}</span>
    </span>
  );
}

function renderLoopRefChip(
  loopId: string,
  fallbackLabel: string | undefined,
  ctx: MarkdownRenderContext,
  key?: string,
) {
  const resolved = ctx.loopTitles?.get(loopId)?.trim();
  const cleanFallback =
    fallbackLabel && !parseLoopDeepLink(fallbackLabel) ? fallbackLabel.trim() : "";
  const cleanId = loopId.trim();
  const defaultFallback = ctx.isEn
    ? `Follow-up ${cleanId.length > 10 ? cleanId.slice(0, 8) : cleanId || "?"}`
    : formatLoopChipFallbackLabel(loopId);
  const label = resolved || cleanFallback || defaultFallback;
  const deepLink = buildLoopDeepLink(loopId);
  const titleText = ctx.onSelectLoop
    ? ctx.L(`查看挂念「${label}」`, `View follow-up “${label}”`)
    : ctx.L(`挂念「${label}」(${deepLink})`, `Follow-up “${label}” (${deepLink})`);

  if (ctx.onSelectLoop) {
    return (
      <button
        key={key}
        type="button"
        className="md-loop-ref"
        title={titleText}
        onClick={() => ctx.onSelectLoop?.(loopId)}
      >
        <Bell size={11.5} className="md-loop-ref-icon" />
        <span className="md-loop-ref-label">{label}</span>
      </button>
    );
  }

  return (
    <span key={key} className="md-loop-ref is-static" title={titleText}>
      <Bell size={11.5} className="md-loop-ref-icon" />
      <span className="md-loop-ref-label">{label}</span>
    </span>
  );
}

function decorateMentions(node: ReactNode, ctx: MarkdownRenderContext): ReactNode {
  if (ctx.disableMentions) return node;
  return Children.map(node, (child, idx) => {
    if (
      typeof child !== "string" ||
      (!child.includes("@") &&
        !child.includes("#") &&
        !child.toLowerCase().includes("clowder://topic/") &&
        !child.toLowerCase().includes("clowder://loop/"))
    ) {
      return child;
    }
    const matches = findInlineTokensInText(child, ctx.mentionAliasTable);
    if (matches.length === 0) return child;

    const parts: ReactNode[] = [];
    let lastIndex = 0;
    for (const m of matches) {
      if (m.start > lastIndex) {
        parts.push(child.slice(lastIndex, m.start));
      }
      const rawToken = child.slice(m.start, m.end);
      if (m.kind === "topic" && m.topicRef) {
        parts.push(
          renderTopicRefChip(m.topicRef.topicId, m.topicRef.label, ctx, `tp-${idx}-${m.start}`),
        );
      } else if (m.kind === "loop" && m.loopRef) {
        parts.push(
          renderLoopRefChip(m.loopRef.loopId, m.loopRef.label, ctx, `lp-${idx}-${m.start}`),
        );
      } else if (m.kind === "mention" && m.agent) {
        parts.push(
          <span
            key={`m-${idx}-${m.start}`}
            className="md-mention-chip"
            title={rawToken}
            style={
              m.agent.color
                ? ({ "--mention-color": m.agent.color } as React.CSSProperties)
                : undefined
            }
          >
            <AgentAvatar agent={m.agent} size={AVATAR_SIZE.text} />
            <span>{m.agent.displayName || m.agent.name}</span>
          </span>,
        );
      } else if (m.kind === "group") {
        const key = rawToken.slice(1).toLowerCase();
        const zhLabel = GROUP_DISPLAY_LABELS[key];
        const groupLabel = zhLabel
          ? ctx.isEn
            ? zhLabel === GROUP_DISPLAY_LABELS.all
              ? "Everyone"
              : "This topic"
            : zhLabel
          : rawToken;
        parts.push(
          <span key={`g-${idx}-${m.start}`} className="md-mention-chip is-group" title={rawToken}>
            <Users size={11.5} className="md-mention-ico" />
            <span>{groupLabel}</span>
          </span>,
        );
      } else {
        const key = rawToken.slice(1).toLowerCase();
        const modeLabel =
          key === "ideate"
            ? ctx.L("并行发散", "Brainstorm")
            : key === "execute"
              ? ctx.L("串行执行", "Execute")
              : key === "critique"
                ? ctx.L("尖锐审校", "Critique")
                : (MODE_DISPLAY_LABELS[key] ?? rawToken.slice(1));
        parts.push(
          <span key={`t-${idx}-${m.start}`} className="md-mode-chip" title={rawToken}>
            <Hash size={11} className="md-mention-ico" />
            <span>{modeLabel}</span>
          </span>,
        );
      }
      lastIndex = m.end;
    }
    if (lastIndex < child.length) parts.push(child.slice(lastIndex));
    return parts;
  });
}

interface MarkdownRenderContext {
  topicId?: string;
  basePath?: string;
  streaming: boolean;
  disableMentions: boolean;
  isEn: boolean;
  L: <T = string>(zh: T, en: T) => T;
  mentionAliasTable: readonly MentionAliasEntry[];
  worksBySlug: Map<string, Work>;
  topicTitles: ReadonlyMap<string, string>;
  onSelectTopic?: (topicId: string) => void;
  loopTitles?: ReadonlyMap<string, string>;
  onSelectLoop?: (loopId: string) => void;
  onOpenFile?: (fileRef: string) => void;
  onOpenWork?: OpenWork;
  onFillComposer?: (text: string) => void;
  onSendPrompt?: (text: string) => void;
  fileActions: FileActionsContextValue | null;
  onOpenLightbox?: (img: LightboxImageItem) => void;
  setLightboxImg: (img: LightboxImageItem | null) => void;
  rootRef: MutableRefObject<HTMLDivElement | null>;
}

const InsideLinkContext = createContext(false);

const REMARK_PLUGINS = [remarkGfm, remarkAutolinkBoundary, remarkMath];
const REHYPE_PLUGINS: React.ComponentProps<typeof ReactMarkdown>["rehypePlugins"] = [
  rehypeRaw,
  rehypeNormalizeLocalFileHrefs,
  [rehypeSanitize, sanitizeSchema],
  rehypeGithubHeadingSlugs,
  [rehypeKatex, { throwOnError: false, strict: false }],
];

function createMarkdownComponents(
  ctxRef: MutableRefObject<MarkdownRenderContext>,
  segmentUnclosedFence: boolean,
): Components {
  return {
    // Pass fenced code blocks cleanly to CodeBlock (bypassing default <pre> wrapper).
    pre({ children }) {
      const ctx = ctxRef.current;
      const child = Children.toArray(children)[0];
      if (isValidElement<{ className?: string; children?: ReactNode }>(child)) {
        const cls = child.props.className ?? "";
        if (!cls.includes("math-display")) {
          const rawCode = extractText(child.props.children);
          return (
            <CodeBlock
              className={cls}
              code={rawCode}
              topicId={ctx.topicId}
              streaming={ctx.streaming && segmentUnclosedFence}
              onFillComposer={ctx.onFillComposer}
              onSendPrompt={ctx.onSendPrompt}
            />
          );
        }
      }
      return <pre className="md-code-pre">{children}</pre>;
    },

    code({ node: _node, className, children, ...rest }) {
      const insideLink = useContext(InsideLinkContext);
      const ctx = ctxRef.current;
      const text = extractText(children);
      // Inline code: detect work refs (`work:<slug>@v1`) or workspace file paths -> clickable chip!
      // Skip when nested inside an <a> (e.g. `[`LeadRoster.tsx:457`](file:///.../LeadRoster.tsx#L457)`)
      // to avoid invalid nested <button> elements and hijacking the outer full-path link.
      if (!insideLink && !className && !text.includes("\n")) {
        const workRef = parseWorkTokenRef(text);
        if (workRef) {
          const matchedWork = ctx.worksBySlug.get(workRef.slug);
          const label = matchedWork?.title?.trim() || workRef.slug;
          const ver = workRef.version ?? matchedWork?.latestVersion;
          const verText = ver !== undefined && ver > 0 ? `v${ver}` : "";
          const tip = matchedWork
            ? ctx.L(
                `点击打开作品「${matchedWork.title}」${verText ? ` (${verText})` : ""}`,
                `Open work “${matchedWork.title}”${verText ? ` (${verText})` : ""}`,
              )
            : ctx.L(
                `点击打开作品 ${workRef.slug}${verText ? ` (${verText})` : ""}`,
                `Open work ${workRef.slug}${verText ? ` (${verText})` : ""}`,
              );
          if (ctx.onOpenWork) {
            return (
              <button
                type="button"
                className="md-work-ref"
                title={tip}
                onClick={() => ctx.onOpenWork?.(matchedWork?.id ?? workRef.slug, workRef.version)}
              >
                <WorkRefKindIcon work={matchedWork} />
                <span className="md-work-ref-label">{label}</span>
                {verText && <span className="md-work-ref-ver">{verText}</span>}
              </button>
            );
          }
          return (
            <span className="md-work-ref is-static" title={workRef.raw}>
              <WorkRefKindIcon work={matchedWork} />
              <span className="md-work-ref-label">{label}</span>
              {verText && <span className="md-work-ref-ver">{verText}</span>}
            </span>
          );
        }
      }
      if (!insideLink && !className && ctx.onOpenFile && ctx.topicId && !text.includes("\n")) {
        const ref = parseCodePathRef(text);
        if (ref) {
          const resolvedRaw =
            ctx.basePath && /^(?:\.\.?[\\/])/.test(ref.path)
              ? resolveRelativeFileRef(ref.raw, ctx.basePath)
              : ref.raw;
          const parsed = parseLocalFileRef(resolvedRaw);
          const mediaKind = classifyFileRefMediaKind(resolvedRaw);
          return (
            <button
              type="button"
              className="md-file-ref"
              title={ctx.L(
                `点击打开 ${parsed.displayPath}（右键更多操作）`,
                `Open ${parsed.displayPath} (right-click for more)`,
              )}
              onClick={() => ctx.onOpenFile?.(resolvedRaw)}
              onContextMenu={(e) => {
                ctx.fileActions?.openContextMenu(e, {
                  fileRef: resolvedRaw,
                  isDir: mediaKind === "dir",
                });
              }}
            >
              <FileRefKindIcon kind={mediaKind} />
              <span>{text}</span>
            </button>
          );
        }
      }
      return (
        <code className={className ? `md-inline-code ${className}` : "md-inline-code"} {...rest}>
          {children}
        </code>
      );
    },

    p({ node: _node, children, ...rest }) {
      return <p {...rest}>{decorateMentions(children, ctxRef.current)}</p>;
    },

    li({ node: _node, children, ...rest }) {
      return (
        <li {...rest}>
          {decorateMentions(children, ctxRef.current)}
        </li>
      );
    },

    blockquote({ node: _node, children, ...rest }) {
      const alert = extractGitHubAlert(children);
      if (alert) {
        const Icon = ALERT_ICONS[alert.kind];
        const label = getAlertLabel(alert.kind, ctxRef.current.L);
        return (
          <div className={`md-alert is-${alert.kind}`}>
            <div className="md-alert-title">
              <Icon size={13.5} />
              <span>{label}</span>
            </div>
            <div className="md-alert-body">{alert.body}</div>
          </div>
        );
      }
      return <blockquote {...rest}>{children}</blockquote>;
    },

    table({ children }) {
      return <TableBlock>{children}</TableBlock>;
    },

    a({ node, href, children, title, className, ...rest }) {
      const ctx = ctxRef.current;
      const classified = classifyMarkdownHref(href);
      const mediaOnly = isMediaOnlyHastElement(node as HastLikeNode | undefined);
      const mergedClass = [className, mediaOnly ? "md-link-media" : ""]
        .filter(Boolean)
        .join(" ") || undefined;

      if (classified.kind === "topic") {
        return (
          <InsideLinkContext.Provider value={true}>
            {renderTopicRefChip(classified.topicId, extractText(children) || title, ctx)}
          </InsideLinkContext.Provider>
        );
      }
      if (classified.kind === "loop") {
        return (
          <InsideLinkContext.Provider value={true}>
            {renderLoopRefChip(classified.loopId, extractText(children) || title, ctx)}
          </InsideLinkContext.Provider>
        );
      }
      if (classified.kind === "file" && ctx.onOpenFile && ctx.topicId) {
        const fileRef = ctx.basePath
          ? resolveRelativeFileRef(classified.fileRef, ctx.basePath)
          : classified.fileRef;
        const parsed = parseLocalFileRef(fileRef);
        const mediaKind = classifyFileRefMediaKind(fileRef);
        const fileTitle =
          title ||
          ctx.L(
            `点击打开 ${parsed.displayPath}（右键更多操作）`,
            `Open ${parsed.displayPath} (right-click for more)`,
          );
        if (mediaOnly) {
          return (
            <InsideLinkContext.Provider value={true}>
              <a
                {...rest}
                href={href}
                className={mergedClass}
                title={fileTitle}
                onClick={(e) => {
                  e.preventDefault();
                  ctx.onOpenFile?.(fileRef);
                }}
                onContextMenu={(e) => {
                  ctx.fileActions?.openContextMenu(e, {
                    fileRef,
                    label: extractText(children) || parsed.basename,
                    isDir: mediaKind === "dir",
                  });
                }}
              >
                {children}
              </a>
            </InsideLinkContext.Provider>
          );
        }
        return (
          <InsideLinkContext.Provider value={true}>
            <button
              type="button"
              className="md-file-ref is-link"
              title={fileTitle}
              onClick={() => ctx.onOpenFile?.(fileRef)}
              onContextMenu={(e) => {
                ctx.fileActions?.openContextMenu(e, {
                  fileRef,
                  label: extractText(children) || parsed.basename,
                  isDir: mediaKind === "dir",
                });
              }}
            >
              <FileRefKindIcon kind={mediaKind} />
              <span>{children}</span>
            </button>
          </InsideLinkContext.Provider>
        );
      }
      if (classified.kind === "anchor") {
        return (
          <InsideLinkContext.Provider value={true}>
            <a
              {...rest}
              href={href}
              className={mergedClass}
              title={title}
              onClick={(e) => {
                const target = findAnchorTargetInRoot(ctx.rootRef.current, href);
                if (target) {
                  e.preventDefault();
                  target.scrollIntoView({ behavior: "smooth", block: "start" });
                }
              }}
            >
              {children}
            </a>
          </InsideLinkContext.Provider>
        );
      }
      return (
        <InsideLinkContext.Provider value={true}>
          <a
            {...rest}
            href={href}
            className={mergedClass}
            title={
              title ||
              (href ? ctx.L(`${href}（右键更多操作）`, `${href} (right-click for more)`) : undefined)
            }
            target="_blank"
            rel="noopener noreferrer"
            onContextMenu={(e) => {
              if (!href || !ctx.fileActions) return;
              ctx.fileActions.openLinkContextMenu(e, {
                url: href,
                label: extractText(children),
              });
            }}
          >
            {children}
          </a>
        </InsideLinkContext.Provider>
      );
    },

    source({ node: _node, srcSet, ...rest }) {
      const ctx = ctxRef.current;
      const resolvedSrcSet = resolveImageSrcSet(
        srcSet,
        ctx.topicId,
        ctx.basePath,
        relayClient.isRemoteMode(),
      );
      if (!resolvedSrcSet) return null;
      return <source {...rest} srcSet={resolvedSrcSet} />;
    },

    video({ node: _node, src, poster, controls, playsInline, className, ...rest }) {
      const ctx = ctxRef.current;
      const resolvedSrc = src ? resolveMarkdownImageSrc(src, ctx.topicId, ctx.basePath) : null;
      if (!resolvedSrc) return null;
      const resolvedPoster = poster
        ? resolveMarkdownImageSrc(poster, ctx.topicId, ctx.basePath)?.url
        : undefined;
      return (
        <video
          {...rest}
          src={resolvedSrc.url}
          poster={resolvedPoster}
          controls={controls ?? true}
          playsInline={playsInline ?? true}
          preload="metadata"
          className={className ? `md-video ${className}` : "md-video"}
        />
      );
    },

    img({ node: _node, src, alt, title, width, height, className, ...rest }) {
      const insideLink = useContext(InsideLinkContext);
      const ctx = ctxRef.current;
      const resolved = resolveMarkdownImageSrc(src, ctx.topicId, ctx.basePath);
      if (!resolved) return null;
      const isRemoteImg = !resolved.localFileRef && /^https?:\/\//i.test(resolved.url);
      const openLightbox = () => {
        const payload: LightboxImageItem = {
          src: resolved.url,
          alt: alt ?? title,
          fileRef: resolved.localFileRef,
        };
        if (ctx.onOpenLightbox) {
          ctx.onOpenLightbox(payload);
        } else {
          ctx.setLightboxImg(payload);
        }
      };
      const imgClass = ["md-img", insideLink ? "is-linked" : "", className]
        .filter(Boolean)
        .join(" ");
      return (
        <RelayImage
          {...rest}
          src={resolved.url}
          alt={alt ?? ""}
          width={width}
          height={height}
          title={
            title ||
            (!insideLink && (resolved.localFileRef || isRemoteImg)
              ? ctx.L("点击放大预览（右键更多操作）", "Click to zoom (right-click for more)")
              : undefined)
          }
          loading="lazy"
          className={imgClass}
          onClick={insideLink ? undefined : openLightbox}
          onContextMenu={(e) => {
            if (resolved.localFileRef) {
              ctx.fileActions?.openContextMenu(e, {
                fileRef: resolved.localFileRef,
                label: alt || title || parseLocalFileRef(resolved.localFileRef).basename,
                imageSrc: resolved.url,
                onOpenLightbox: openLightbox,
              });
            } else if (isRemoteImg) {
              ctx.fileActions?.openLinkContextMenu(e, {
                url: resolved.url,
                label: alt || title,
                imageSrc: resolved.url,
                onOpenLightbox: openLightbox,
              });
            }
          }}
        />
      );
    },
  };
}

function MarkdownContentInner({
  content,
  topicId,
  basePath,
  agents,
  works,
  streaming = false,
  compact = false,
  disableMentions = false,
  onOpenFile,
  onOpenWork,
  onFillComposer,
  onSendPrompt,
  onOpenLightbox,
}: MarkdownContentProps) {
  const { L, isEn, resolvedLocale } = useI18n();
  const [lightboxImg, setLightboxImg] = useState<LightboxImageItem | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fileActions = useFileActions();
  const topicLinkCtx = useTopicLinkContext();

  const { presets } = useUIStyle();
  const preprocessed = useMemo(
    () => preprocessMarkdown(content, streaming),
    [content, streaming],
  );
  const mentionAliasTable = useMemo(
    () => buildMentionAliasTable(agents ?? [], presets, { includeUnavailable: true }),
    [agents, presets],
  );
  const worksBySlug = useMemo(() => {
    const map = new Map<string, Work>();
    for (const w of works ?? []) {
      if (w.slug) map.set(w.slug, w);
    }
    return map;
  }, [works]);

  useEffect(() => {
    const ensure = topicLinkCtx.onEnsureTopicTitles;
    if (!ensure || !content) return;
    const ids = extractReferencedTopicIdsFromText(content);
    if (ids.length === 0) return;
    const missing = ids.filter((id) => !topicLinkCtx.topicTitles.has(id));
    if (missing.length > 0) {
      ensure(missing);
    }
  }, [content, topicLinkCtx.topicTitles, topicLinkCtx.onEnsureTopicTitles]);

  const ctxRef = useRef<MarkdownRenderContext>({
    topicId,
    basePath,
    streaming,
    disableMentions,
    isEn,
    L,
    mentionAliasTable,
    worksBySlug,
    topicTitles: topicLinkCtx.topicTitles,
    onSelectTopic: topicLinkCtx.onSelectTopic,
    loopTitles: topicLinkCtx.loopTitles,
    onSelectLoop: topicLinkCtx.onSelectLoop,
    onOpenFile,
    onOpenWork,
    onFillComposer,
    onSendPrompt,
    fileActions,
    onOpenLightbox,
    setLightboxImg,
    rootRef,
  });
  ctxRef.current = {
    topicId,
    basePath,
    streaming,
    disableMentions,
    isEn,
    L,
    mentionAliasTable,
    worksBySlug,
    topicTitles: topicLinkCtx.topicTitles,
    onSelectTopic: topicLinkCtx.onSelectTopic,
    loopTitles: topicLinkCtx.loopTitles,
    onSelectLoop: topicLinkCtx.onSelectLoop,
    onOpenFile,
    onOpenWork,
    onFillComposer,
    onSendPrompt,
    fileActions,
    onOpenLightbox,
    setLightboxImg,
    rootRef,
  };

  const components = useMemo(
    () => ({
      closed: createMarkdownComponents(ctxRef, false),
      unclosed: createMarkdownComponents(ctxRef, true),
    }),
    [resolvedLocale],
  );

  if (preprocessed.segments.length === 0) return null;

  return (
    <div ref={rootRef} className={`md-root${compact ? " is-compact" : ""}`}>
      {preprocessed.segments.map((seg, idx) => {
        if (seg.kind === "frontmatter") {
          const previewPairs = seg.entries
            .filter((e) => e.value && !e.value.includes("\n"))
            .slice(0, 2)
            .map((e) => `${e.key}: ${e.value.length > 36 ? `${e.value.slice(0, 35)}…` : e.value}`)
            .join(" · ");
          return (
            <details key={`fm-${idx}`} className="md-frontmatter">
              <summary className="md-frontmatter-summary">
                <span className="md-frontmatter-badge">
                  {L(`属性 · ${seg.entries.length}`, `Properties · ${seg.entries.length}`)}
                </span>
                {previewPairs && <span className="md-frontmatter-preview">{previewPairs}</span>}
              </summary>
              <dl className="md-frontmatter-list">
                {seg.entries.map((e, ei) => (
                  <div key={`${e.key}-${ei}`} className="md-frontmatter-row">
                    <dt>{e.key}</dt>
                    <dd>{e.value || "—"}</dd>
                  </div>
                ))}
              </dl>
            </details>
          );
        }
        if (seg.kind === "visual") {
          return (
            <HtmlVisualFrame
              key={`vis-${idx}-${seg.file}`}
              file={seg.file}
              title={seg.title}
              topicId={topicId}
              streaming={streaming}
              onFillComposer={onFillComposer}
              onSendPrompt={onSendPrompt}
            />
          );
        }
        return (
          <ReactMarkdown
            key={`md-${idx}`}
            remarkPlugins={REMARK_PLUGINS}
            rehypePlugins={REHYPE_PLUGINS}
            urlTransform={markdownUrlTransform}
            components={seg.unclosedFence ? components.unclosed : components.closed}
          >
            {seg.text}
          </ReactMarkdown>
        );
      })}

      {lightboxImg && (
        <ImageLightbox
          src={lightboxImg.src}
          alt={lightboxImg.alt}
          fileRef={lightboxImg.fileRef}
          onOpenFile={onOpenFile}
          onClose={() => setLightboxImg(null)}
        />
      )}
    </div>
  );
}

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return "";
}

export const MarkdownContent = memo(MarkdownContentInner);
