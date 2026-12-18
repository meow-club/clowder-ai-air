import "katex/dist/katex.min.css";
import {
  AlertCircle,
  AlertTriangle,
  FileText,
  Film,
  Flame,
  Folder,
  Hash,
  Image as ImageIcon,
  Info,
  Lightbulb,
  Music,
  Users,
} from "lucide-react";
import React, {
  Children,
  createContext,
  isValidElement,
  memo,
  useContext,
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
import { topicFileRawUrl, type Agent } from "../../lib/api";
import {
  buildMentionAliasTable,
  findInlineTokensInText,
  GROUP_DISPLAY_LABELS,
  MODE_DISPLAY_LABELS,
  type MentionAliasEntry,
} from "../../lib/composerHighlight";
import {
  classifyFileRefMediaKind,
  classifyMarkdownHref,
  markdownUrlTransform,
  parseLocalFileRef,
  rehypeNormalizeLocalFileHrefs,
  resolveRelativeFileRef,
  type LocalFileMediaKind,
} from "../../lib/fileRef";
import { useUIStyle } from "../../lib/uiStyle";
import { AVATAR_SIZE, AgentAvatar } from "../AgentAvatar";
import { useFileActions, type FileActionsContextValue } from "../FileContextMenu";
import { RelayImage } from "../RelayImage";
import { CodeBlock } from "./CodeBlock";
import { ImageLightbox } from "./FilePreviewModal";
import { HtmlVisualFrame } from "./HtmlVisualFrame";
import { TableBlock } from "./TableBlock";
import { parseCodePathRef, preprocessMarkdown } from "./preprocess";

export interface MarkdownContentProps {
  content: string;
  topicId?: string;
  basePath?: string;
  agents?: Agent[];
  streaming?: boolean;
  compact?: boolean;
  onOpenFile?: (fileRef: string) => void;
  onFillComposer?: (text: string) => void;
  onSendPrompt?: (text: string) => void;
}

// Allow safe rich HTML elements (details/summary/kbd/mark/sub/sup/task checkbox) and math classes
// before rehype-katex transforms math nodes into KaTeX DOM.
const sanitizeSchema = {
  ...defaultSchema,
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
  ],
  protocols: {
    ...defaultSchema.protocols,
    href: ["http", "https", "mailto", "file"],
    src: ["http", "https", "file", "data"],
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
  },
};

type AlertKind = "note" | "tip" | "important" | "warning" | "caution";

const ALERT_META: Record<AlertKind, { label: string; Icon: typeof Info }> = {
  note: { label: "说明", Icon: Info },
  tip: { label: "提示", Icon: Lightbulb },
  important: { label: "重要", Icon: AlertCircle },
  warning: { label: "注意", Icon: AlertTriangle },
  caution: { label: "警告", Icon: Flame },
};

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

function resolveImageSrc(
  src: string | undefined,
  topicId?: string,
  basePath?: string,
): { url: string; localFileRef?: string } | null {
  if (!src) return null;
  const s = src.trim();
  if (!s) return null;
  if (
    s.startsWith("http://") ||
    s.startsWith("https://") ||
    s.startsWith("data:") ||
    s.startsWith("blob:") ||
    s.startsWith("/api/")
  ) {
    return { url: s };
  }
  if (topicId) {
    const localRef = basePath ? resolveRelativeFileRef(s, basePath) : s;
    return { url: topicFileRawUrl(topicId, localRef), localFileRef: localRef };
  }
  return { url: s };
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

function decorateMentions(node: ReactNode, aliasTable: readonly MentionAliasEntry[]): ReactNode {
  return Children.map(node, (child, idx) => {
    if (typeof child !== "string" || (!child.includes("@") && !child.includes("#"))) {
      return child;
    }
    const matches = findInlineTokensInText(child, aliasTable);
    if (matches.length === 0) return child;

    const parts: ReactNode[] = [];
    let lastIndex = 0;
    for (const m of matches) {
      if (m.start > lastIndex) {
        parts.push(child.slice(lastIndex, m.start));
      }
      const rawToken = child.slice(m.start, m.end);
      if (m.kind === "mention" && m.agent) {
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
        parts.push(
          <span key={`g-${idx}-${m.start}`} className="md-mention-chip is-group" title={rawToken}>
            <Users size={11.5} className="md-mention-ico" />
            <span>{GROUP_DISPLAY_LABELS[key] ?? rawToken}</span>
          </span>,
        );
      } else {
        const key = rawToken.slice(1).toLowerCase();
        parts.push(
          <span key={`t-${idx}-${m.start}`} className="md-mode-chip" title={rawToken}>
            <Hash size={11} className="md-mention-ico" />
            <span>{MODE_DISPLAY_LABELS[key] ?? rawToken.slice(1)}</span>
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
  mentionAliasTable: readonly MentionAliasEntry[];
  onOpenFile?: (fileRef: string) => void;
  onFillComposer?: (text: string) => void;
  onSendPrompt?: (text: string) => void;
  fileActions: FileActionsContextValue | null;
  setLightboxImg: (img: { src: string; alt?: string; fileRef?: string } | null) => void;
}

const InsideLinkContext = createContext(false);

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS: React.ComponentProps<typeof ReactMarkdown>["rehypePlugins"] = [
  rehypeRaw,
  rehypeNormalizeLocalFileHrefs,
  [rehypeSanitize, sanitizeSchema],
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
      // Inline code: detect workspace file paths & line numbers -> clickable chip!
      // Skip when nested inside an <a> (e.g. `[`LeadRoster.tsx:457`](file:///.../LeadRoster.tsx#L457)`)
      // to avoid invalid nested <button> elements and hijacking the outer full-path link.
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
              title={`点击打开 ${parsed.displayPath}（右键更多操作）`}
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

    p({ children }) {
      return <p>{decorateMentions(children, ctxRef.current.mentionAliasTable)}</p>;
    },

    li({ children, className }) {
      return (
        <li className={className}>
          {decorateMentions(children, ctxRef.current.mentionAliasTable)}
        </li>
      );
    },

    blockquote({ children }) {
      const alert = extractGitHubAlert(children);
      if (alert) {
        const { label, Icon } = ALERT_META[alert.kind];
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
      return <blockquote>{children}</blockquote>;
    },

    table({ children }) {
      return <TableBlock>{children}</TableBlock>;
    },

    a({ href, children, title }) {
      const ctx = ctxRef.current;
      const classified = classifyMarkdownHref(href);
      if (classified.kind === "file" && ctx.onOpenFile && ctx.topicId) {
        const fileRef = ctx.basePath
          ? resolveRelativeFileRef(classified.fileRef, ctx.basePath)
          : classified.fileRef;
        const parsed = parseLocalFileRef(fileRef);
        const mediaKind = classifyFileRefMediaKind(fileRef);
        return (
          <InsideLinkContext.Provider value={true}>
            <button
              type="button"
              className="md-file-ref is-link"
              title={title || `点击打开 ${parsed.displayPath}（右键更多操作）`}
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
            <a href={href} title={title}>
              {children}
            </a>
          </InsideLinkContext.Provider>
        );
      }
      return (
        <InsideLinkContext.Provider value={true}>
          <a
            href={href}
            title={title || (href ? `${href}（右键更多操作）` : undefined)}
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

    img({ src, alt, title }) {
      const ctx = ctxRef.current;
      const resolved = resolveImageSrc(src, ctx.topicId, ctx.basePath);
      if (!resolved) return null;
      const isRemoteImg = !resolved.localFileRef && /^https?:\/\//i.test(resolved.url);
      const openLightbox = () =>
        ctx.setLightboxImg({
          src: resolved.url,
          alt: alt ?? title,
          fileRef: resolved.localFileRef,
        });
      return (
        <RelayImage
          src={resolved.url}
          alt={alt ?? ""}
          title={
            title ||
            (resolved.localFileRef || isRemoteImg ? "点击放大预览（右键更多操作）" : undefined)
          }
          loading="lazy"
          className="md-img"
          onClick={openLightbox}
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
  streaming = false,
  compact = false,
  onOpenFile,
  onFillComposer,
  onSendPrompt,
}: MarkdownContentProps) {
  const [lightboxImg, setLightboxImg] = useState<{
    src: string;
    alt?: string;
    fileRef?: string;
  } | null>(null);
  const fileActions = useFileActions();

  const { presets } = useUIStyle();
  const preprocessed = useMemo(
    () => preprocessMarkdown(content, streaming),
    [content, streaming],
  );
  const mentionAliasTable = useMemo(
    () => buildMentionAliasTable(agents ?? [], presets, { includeUnavailable: true }),
    [agents, presets],
  );

  const ctxRef = useRef<MarkdownRenderContext>({
    topicId,
    basePath,
    streaming,
    mentionAliasTable,
    onOpenFile,
    onFillComposer,
    onSendPrompt,
    fileActions,
    setLightboxImg,
  });
  ctxRef.current = {
    topicId,
    basePath,
    streaming,
    mentionAliasTable,
    onOpenFile,
    onFillComposer,
    onSendPrompt,
    fileActions,
    setLightboxImg,
  };

  const components = useMemo(
    () => ({
      closed: createMarkdownComponents(ctxRef, false),
      unclosed: createMarkdownComponents(ctxRef, true),
    }),
    [],
  );

  if (preprocessed.segments.length === 0) return null;

  return (
    <div className={`md-root${compact ? " is-compact" : ""}`}>
      {preprocessed.segments.map((seg, idx) => {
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
