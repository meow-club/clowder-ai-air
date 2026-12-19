import { memo, useMemo, useState } from "react";
import {
  Brain,
  Check,
  ChevronRight,
  Copy,
  Eye,
  Globe,
  Pencil,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import type { Agent, Message, ToolEvent, ToolImage } from "../lib/api";
import { clipLivePreviewLines } from "../lib/agentSilence";
import { formatStepDuration } from "../lib/messageTimeline";
import { useFileActions } from "./FileContextMenu";
import { RelayImage } from "./RelayImage";
import { MarkdownContent } from "./markdown/MarkdownContent";
import { WorkingIndicator } from "./WorkingIndicator";
import { tr, useI18n } from "../lib/i18n";
import "../styles/process-steps.css";

export type ToolCategory = "shell" | "read" | "edit" | "search" | "web" | "other";

export type ProcessItem =
  | {
      id: string;
      kind: "thinking";
      text: string;
      durationMs?: number;
      running: boolean;
    }
  | {
      id: string;
      kind: "tool";
      toolName: string;
      category: ToolCategory;
      verb: string;
      target: string;
      rawInput: string;
      rawOutput: string;
      images?: ToolImage[];
      status: "running" | "ok" | "error";
      exitCode?: number;
      durationMs?: number;
    };

export interface DiffLine {
  kind: "ctx" | "add" | "del";
  text: string;
}

type IOTab = "input" | "output" | "all";

const MAX_INLINE_CHARS = 24000;

function basenameOf(raw: string): string {
  const cleaned = raw.trim().replace(/[?#].*$/, "").replace(/\/+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

function classifyTool(toolName: string): { category: ToolCategory; verb: string } {
  const norm = toolName.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (
    norm === "bash" ||
    norm === "shell" ||
    norm === "sh" ||
    norm === "zsh" ||
    norm === "run_command" ||
    norm === "execute_command" ||
    norm === "exec_command" ||
    norm === "command_execution" ||
    norm === "commandexecution" ||
    norm === "terminal"
  ) {
    return { category: "shell", verb: "Shell" };
  }
  if (
    norm === "read" ||
    norm === "read_file" ||
    norm === "view_file" ||
    norm === "view_file_outline" ||
    norm === "view_code_item" ||
    norm === "view_image" ||
    norm === "image_view" ||
    norm === "imageview" ||
    norm === "read_image" ||
    norm === "open_image" ||
    norm === "inspect_image" ||
    norm === "show_image" ||
    norm === "cat" ||
    norm === "ls" ||
    norm === "list_dir" ||
    toolName.trim().toLowerCase().startsWith("file ")
  ) {
    return { category: "read", verb: "Read" };
  }
  if (norm.includes("screenshot")) {
    return { category: "web", verb: "Screenshot" };
  }
  if (
    norm === "edit" ||
    norm === "edit_file" ||
    norm === "write" ||
    norm === "write_file" ||
    norm === "write_to_file" ||
    norm === "multiedit" ||
    norm === "multi_replace_file_content" ||
    norm === "replace_file_content" ||
    norm === "apply_patch" ||
    norm === "file_change" ||
    norm === "filechange" ||
    norm === "notebookedit"
  ) {
    return { category: "edit", verb: "Edit" };
  }
  if (
    norm === "grep" ||
    norm === "glob" ||
    norm === "ripgrep" ||
    norm === "grep_search" ||
    norm === "find_by_name" ||
    norm === "search_files" ||
    norm === "find"
  ) {
    return { category: "search", verb: "Search" };
  }
  if (
    norm === "websearch" ||
    norm === "web_search" ||
    norm === "search_web" ||
    norm === "webfetch" ||
    norm === "web_fetch" ||
    norm === "read_url_content" ||
    norm === "fetch"
  ) {
    return { category: "web", verb: "Web" };
  }
  return { category: "other", verb: toolName.replace(/\s+/g, " ").trim() || tr("工具", "Tool") };
}

function tryParseJSONObject(raw: string): Record<string, unknown> | null {
  const s = raw.trim();
  if (!s.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed or partial JSON
  }
  return null;
}

function summarizeToolTarget(toolName: string, rawInput: string): string {
  const obj = tryParseJSONObject(rawInput);
  if (obj) {
    for (const key of ["command", "cmd", "CommandLine"]) {
      const v = obj[key];
      if (typeof v === "string" && v.trim()) {
        return v.replace(/\s+/g, " ").trim();
      }
    }
    for (const key of ["file_path", "path", "filepath", "file", "target_file", "Path", "TargetFile"]) {
      const v = obj[key];
      if (typeof v === "string" && v.trim()) {
        const start = obj.start_line ?? obj.StartLine ?? obj.offset;
        const end = obj.end_line ?? obj.EndLine;
        const range =
          typeof start === "number" && typeof end === "number"
            ? ` (L${start}-L${end})`
            : typeof start === "number" && start > 1
              ? ` (L${start}+)`
              : "";
        return `${v.trim()}${range}`;
      }
    }
    for (const key of ["pattern", "query", "Query", "url", "Url", "description"]) {
      const v = obj[key];
      if (typeof v === "string" && v.trim()) {
        return v.replace(/\s+/g, " ").trim();
      }
    }
  }
  const plain = rawInput.replace(/\s+/g, " ").trim();
  if (plain) return plain;
  return toolName || tr("工具", "Tool");
}

function formatDuration(ms?: number): string {
  return formatStepDuration(ms);
}

function formatInputPayload(category: ToolCategory, rawInput: string): {
  label: string;
  text: string;
  isCmd?: boolean;
  diff?: DiffLine[];
  diffPath?: string;
} {
  const obj = tryParseJSONObject(rawInput);
  if (obj) {
    if (category === "shell") {
      const cmd = obj.command ?? obj.cmd ?? obj.CommandLine;
      if (typeof cmd === "string" && cmd.trim()) {
        return { label: tr("命令", "Command"), text: cmd.trim(), isCmd: true };
      }
    }

    if (category === "edit") {
      const filePath = String(
        obj.file_path ?? obj.path ?? obj.filepath ?? obj.Path ?? obj.TargetFile ?? "",
      ).trim();
      const oldStr = typeof obj.old_string === "string"
        ? obj.old_string
        : typeof obj.Target === "string"
          ? obj.Target
          : typeof obj.TargetContent === "string"
            ? obj.TargetContent
            : null;
      const newStr = typeof obj.new_string === "string"
        ? obj.new_string
        : typeof obj.Replacement === "string"
          ? obj.Replacement
          : typeof obj.ReplacementContent === "string"
            ? obj.ReplacementContent
            : null;
      if (oldStr !== null && newStr !== null) {
        const diff: DiffLine[] = [];
        for (const l of oldStr.split("\n")) diff.push({ kind: "del", text: `- ${l}` });
        for (const l of newStr.split("\n")) diff.push({ kind: "add", text: `+ ${l}` });
        return {
          label: tr("编辑内容", "Changes"),
          text: rawInput,
          diff,
          diffPath: filePath || undefined,
        };
      }
      if (Array.isArray(obj.Edits) || Array.isArray(obj.edits)) {
        const edits = (obj.Edits ?? obj.edits) as Array<Record<string, unknown>>;
        const diff: DiffLine[] = [];
        edits.forEach((ed, idx) => {
          if (idx > 0) diff.push({ kind: "ctx", text: "···" });
          const o = typeof ed.Target === "string" ? ed.Target : typeof ed.old_string === "string" ? ed.old_string : "";
          const n = typeof ed.Replacement === "string" ? ed.Replacement : typeof ed.new_string === "string" ? ed.new_string : "";
          if (o) for (const l of o.split("\n")) diff.push({ kind: "del", text: `- ${l}` });
          if (n) for (const l of n.split("\n")) diff.push({ kind: "add", text: `+ ${l}` });
        });
        if (diff.length > 0) {
          return {
            label: tr("编辑内容", "Changes"),
            text: rawInput,
            diff,
            diffPath: filePath || undefined,
          };
        }
      }
    }

    if (category === "read") {
      const lines: string[] = [];
      for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined && v !== null && v !== "") {
          lines.push(`${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
        }
      }
      if (lines.length > 0) {
        return { label: tr("读取参数", "Read parameters"), text: lines.join("\n") };
      }
    }

    return { label: tr("输入参数", "Input"), text: JSON.stringify(obj, null, 2) };
  }

  return {
    label: category === "shell" ? tr("命令", "Command") : tr("输入", "Input"),
    text: rawInput.trim(),
    isCmd: category === "shell",
  };
}

function tryParseUnifiedDiff(rawOutput: string): DiffLine[] | null {
  const s = rawOutput.trim();
  if (!s) return null;
  const lines = s.split("\n");
  let addCount = 0;
  let delCount = 0;
  let hasHeader = false;
  for (const line of lines) {
    if (line.startsWith("@@ ") || line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      hasHeader = true;
    } else if (line.startsWith("+")) {
      addCount++;
    } else if (line.startsWith("-")) {
      delCount++;
    }
  }
  if (!hasHeader && (addCount === 0 || delCount === 0)) {
    return null;
  }
  return lines.map((line) => {
    if (line.startsWith("+") && !line.startsWith("+++")) return { kind: "add", text: line };
    if (line.startsWith("-") && !line.startsWith("---")) return { kind: "del", text: line };
    return { kind: "ctx", text: line };
  });
}

/**
 * Pure function that builds an ordered, paired timeline of thinking blocks and tool calls
 * while staying backward-compatible with legacy messages that only stored flat `thinking`
 * + un-paired `toolEvents`.
 */
export function buildProcessTimeline(message: Pick<Message, "thinking" | "toolEvents" | "status">): ProcessItem[] {
  const events: ToolEvent[] = message.toolEvents ?? [];
  const isStreaming = message.status === "streaming";
  const items: ProcessItem[] = [];
  const toolIndexById = new Map<string, number>();
  let hasInlineThinking = false;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.type === "thinking") {
      const text = (ev.output ?? ev.input ?? "").trim();
      if (!text && !isStreaming) continue;
      hasInlineThinking = true;
      items.push({
        id: ev.id || `think-${i}`,
        kind: "thinking",
        text: ev.output ?? ev.input ?? "",
        durationMs: ev.durationMs,
        running: false,
      });
      continue;
    }

    if (ev.type === "tool_use") {
      const { category, verb } = classifyTool(ev.toolName);
      const id = ev.id || `tool-${i}`;
      const idx = items.length;
      items.push({
        id,
        kind: "tool",
        toolName: ev.toolName,
        category,
        verb,
        target: summarizeToolTarget(ev.toolName, ev.input ?? ""),
        rawInput: ev.input ?? "",
        rawOutput: ev.output ?? "",
        status: isStreaming ? "running" : ev.status === "error" ? "error" : "ok",
        exitCode: ev.exitCode,
        durationMs: ev.durationMs,
      });
      if (ev.id) {
        toolIndexById.set(ev.id, idx);
      }
      continue;
    }

    if (ev.type === "tool_result") {
      let matchIdx: number | undefined = ev.id ? toolIndexById.get(ev.id) : undefined;
      if (matchIdx === undefined) {
        for (let j = items.length - 1; j >= 0; j--) {
          const cand = items[j];
          if (
            cand.kind === "tool" &&
            (cand.status === "running" || cand.rawOutput === "") &&
            (!ev.toolName || cand.toolName === ev.toolName)
          ) {
            matchIdx = j;
            break;
          }
        }
      }
      const nextStatus: "ok" | "error" =
        ev.status === "error" || (typeof ev.exitCode === "number" && ev.exitCode !== 0)
          ? "error"
          : "ok";
      if (matchIdx !== undefined) {
        const target = items[matchIdx];
        if (target.kind === "tool") {
          target.rawOutput = ev.output ?? "";
          if (ev.images && ev.images.length > 0) {
            target.images = target.images ? [...target.images, ...ev.images] : [...ev.images];
          }
          target.status = nextStatus;
          if (ev.exitCode !== undefined) target.exitCode = ev.exitCode;
          if (ev.durationMs !== undefined && ev.durationMs > 0) target.durationMs = ev.durationMs;
          if (!target.toolName && ev.toolName) {
            const cls = classifyTool(ev.toolName);
            target.toolName = ev.toolName;
            target.category = cls.category;
            target.verb = cls.verb;
          }
        }
      } else {
        const fallbackTool = tr("工具", "Tool");
        const { category, verb } = classifyTool(ev.toolName || fallbackTool);
        items.push({
          id: ev.id || `result-${i}`,
          kind: "tool",
          toolName: ev.toolName || fallbackTool,
          category,
          verb,
          target: ev.toolName || tr("工具返回", "Tool result"),
          rawInput: "",
          rawOutput: ev.output ?? "",
          images: ev.images && ev.images.length > 0 ? [...ev.images] : undefined,
          status: nextStatus,
          exitCode: ev.exitCode,
          durationMs: ev.durationMs,
        });
      }
    }
  }

  // Legacy messages (or streams where thinking arrived without stepId): prepend thinking block.
  if (!hasInlineThinking && message.thinking && message.thinking.trim().length > 0) {
    items.unshift({
      id: "think-legacy",
      kind: "thinking",
      text: message.thinking,
      running: false,
    });
  }

  // Mark the trailing thinking item as live when streaming and no active tool is running.
  if (isStreaming && items.length > 0) {
    const last = items[items.length - 1];
    if (last.kind === "thinking") {
      last.running = true;
    }
  }

  return items;
}

export function summarizeProcessTimeline(
  items: ProcessItem[],
  isStreaming: boolean,
  hasBodyContent: boolean,
  elapsedMs?: number,
): { text: string; meta: string; live: boolean } {
  const counts: Record<ToolCategory, number> = {
    shell: 0,
    read: 0,
    edit: 0,
    search: 0,
    web: 0,
    other: 0,
  };
  let sumItemMs = 0;
  let runningTool: Extract<ProcessItem, { kind: "tool" }> | null = null;
  let thinkingCount = 0;

  for (const item of items) {
    if (item.durationMs && item.durationMs > 0) sumItemMs += item.durationMs;
    if (item.kind === "thinking") {
      thinkingCount++;
    } else {
      counts[item.category]++;
      if (item.status === "running") runningTool = item;
    }
  }
  const displayDurationMs = elapsedMs && elapsedMs > 0 ? elapsedMs : sumItemMs;

  const phrases: string[] = [];
  if (counts.shell > 0) {
    phrases.push(
      tr(
        `运行了 ${counts.shell} 个命令`,
        `Ran ${counts.shell} ${counts.shell === 1 ? "command" : "commands"}`,
      ),
    );
  }
  if (counts.read > 0) {
    phrases.push(
      tr(
        `读取了 ${counts.read} 个文件`,
        `Read ${counts.read} ${counts.read === 1 ? "file" : "files"}`,
      ),
    );
  }
  if (counts.edit > 0) {
    phrases.push(
      tr(
        `编辑了 ${counts.edit} 个文件`,
        `Edited ${counts.edit} ${counts.edit === 1 ? "file" : "files"}`,
      ),
    );
  }
  if (counts.search > 0) {
    phrases.push(
      tr(
        `搜索了 ${counts.search} 次`,
        `${counts.search} ${counts.search === 1 ? "search" : "searches"}`,
      ),
    );
  }
  if (counts.web > 0) {
    phrases.push(
      tr(
        `检索了 ${counts.web} 次网页`,
        `${counts.web} web ${counts.web === 1 ? "lookup" : "lookups"}`,
      ),
    );
  }
  if (counts.other > 0) {
    phrases.push(
      tr(
        `调用了 ${counts.other} 次工具`,
        `Called ${counts.other} ${counts.other === 1 ? "tool" : "tools"}`,
      ),
    );
  }

  const joined =
    phrases.length > 1
      ? tr(
          `${phrases.slice(0, -1).join("、")} 并 ${phrases[phrases.length - 1]}`,
          `${phrases.slice(0, -1).join(", ")} and ${phrases[phrases.length - 1]}`,
        )
      : phrases[0] ?? "";

  const live = isStreaming && (!hasBodyContent || Boolean(runningTool));

  if (live && runningTool) {
    const shortTarget =
      runningTool.category === "read" || runningTool.category === "edit"
        ? basenameOf(runningTool.target.replace(/\s*\(L.*\)$/, ""))
        : runningTool.target;
    const clipped = shortTarget.length > 44 ? `${shortTarget.slice(0, 43)}…` : shortTarget;
    return {
      text: tr(
        `正在${runningTool.category === "read" ? "读取" : runningTool.category === "edit" ? "编辑" : "运行"} ${clipped}…`,
        `${runningTool.category === "read" ? "Reading" : runningTool.category === "edit" ? "Editing" : "Running"} ${clipped}…`,
      ),
      meta: phrases.length > 0 ? phrases.join(" · ") : "",
      live: true,
    };
  }

  if (live && thinkingCount > 0 && phrases.length === 0) {
    return { text: tr("思考中…", "Thinking…"), meta: "", live: true };
  }

  if (joined) {
    return {
      text: joined,
      meta: formatDuration(displayDurationMs),
      live: false,
    };
  }

  return {
    text: isStreaming && !hasBodyContent ? tr("思考中…", "Thinking…") : tr("已思考", "Thought"),
    meta: formatDuration(displayDurationMs),
    live: isStreaming && !hasBodyContent,
  };
}

function StepIcon({ item }: { item: ProcessItem }) {
  if (item.kind === "thinking") return <Brain size={14} />;
  switch (item.category) {
    case "shell":
      return <Terminal size={14} />;
    case "read":
      return <Eye size={14} />;
    case "edit":
      return <Pencil size={14} />;
    case "search":
      return <Search size={14} />;
    case "web":
      return <Globe size={14} />;
    default:
      return <Wrench size={14} />;
  }
}

function CopyTextButton({ text }: { text: string }) {
  const { L } = useI18n();
  const [copied, setCopied] = useState(false);
  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };
  return (
    <button
      type="button"
      className={`ps-copy-btn${copied ? " is-copied" : ""}`}
      onClick={handleCopy}
      aria-label={copied ? L("已复制", "Copied") : L("复制", "Copy")}
    >
      {copied ? <Check size={11.5} /> : <Copy size={11.5} />}
      <span>{copied ? L("已复制", "Copied") : L("复制", "Copy")}</span>
    </button>
  );
}

function TruncatedPre({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const { L } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const needsTrunc = !expanded && text.length > MAX_INLINE_CHARS;
  const shown = needsTrunc ? text.slice(0, MAX_INLINE_CHARS) : text;
  return (
    <>
      <pre className={`ps-pre${className ? ` ${className}` : ""}`}>{shown}</pre>
      {needsTrunc && (
        <button
          type="button"
          className="ps-trunc-btn"
          onClick={() => setExpanded(true)}
        >
          {L(
            `展开剩余 ${(text.length - MAX_INLINE_CHARS).toLocaleString()} 字符`,
            `Show remaining ${(text.length - MAX_INLINE_CHARS).toLocaleString()} chars`,
          )}
        </button>
      )}
    </>
  );
}

interface ProcessStepRowProps {
  item: ProcessItem;
  isOpen: boolean;
  onToggle: () => void;
  topicId: string;
  agents: Agent[];
  silentHint?: string;
  onOpenFile: (path: string) => void;
  onOpenLightbox?: (img: { src: string; alt?: string; fileRef?: string }) => void;
}

function ToolImageTile({
  img,
  label,
  onOpenLightbox,
}: {
  img: ToolImage;
  label: string;
  onOpenLightbox?: (img: { src: string; alt?: string; fileRef?: string }) => void;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const [isSmall, setIsSmall] = useState(false);

  const openImg = () => {
    if (onOpenLightbox) {
      onOpenLightbox({ src: img.url, alt: label, fileRef: img.path || undefined });
    } else {
      window.open(img.url, "_blank", "noopener,noreferrer");
    }
  };
  const tooltip = img.path
    ? L(`${img.path}（点击查看大图）`, `${img.path} (click to zoom)`)
    : L(`${label}（点击查看大图）`, `${label} (click to zoom)`);

  return (
    <button
      type="button"
      className={`ps-media-tile${isSmall ? " is-small" : ""}`}
      title={tooltip}
      aria-label={L(`查看图片 ${label}`, `View image ${label}`)}
      onClick={(e) => {
        e.stopPropagation();
        openImg();
      }}
      onContextMenu={(e) => {
        if (!img.path || !fileActions) return;
        const downloadUrl = `${img.url}${img.url.includes("?") ? "&" : "?"}download=1`;
        fileActions.openContextMenu(e, {
          fileRef: img.path,
          label,
          imageSrc: img.url,
          downloadUrl,
          onOpenLightbox: openImg,
        });
      }}
    >
      <RelayImage
        src={img.url}
        alt={label}
        loading="lazy"
        onLoad={(e) => {
          const el = e.currentTarget;
          if (
            el.naturalWidth > 0 &&
            el.naturalHeight > 0 &&
            el.naturalWidth < 72 &&
            el.naturalHeight < 72
          ) {
            setIsSmall(true);
          }
        }}
      />
      <span className="ps-media-label" aria-hidden="true">
        {label}
      </span>
    </button>
  );
}

function ToolImageGrid({
  images,
  compact = false,
  onOpenLightbox,
}: {
  images: ToolImage[];
  compact?: boolean;
  onOpenLightbox?: (img: { src: string; alt?: string; fileRef?: string }) => void;
}) {
  const { L } = useI18n();
  if (images.length === 0) return null;
  return (
    <div
      className={`ps-media-strip${images.length === 1 ? " is-single" : ""}${compact ? " is-compact" : ""}`}
    >
      {images.map((img, idx) => {
        const label = img.name || (img.path ? basenameOf(img.path) : L("图片", "Image"));
        return (
          <ToolImageTile
            key={`${img.url}-${idx}`}
            img={img}
            label={label}
            onOpenLightbox={onOpenLightbox}
          />
        );
      })}
    </div>
  );
}

/**
 * Single unified component for BOTH collapsed and expanded step states.
 * The header row geometry never switches DOM shape, preventing layout shift on toggle.
 */
function ProcessStepRow({
  item,
  isOpen,
  onToggle,
  topicId,
  agents,
  silentHint,
  onOpenFile,
  onOpenLightbox,
}: ProcessStepRowProps) {
  const { L, resolvedLocale } = useI18n();
  const fileActions = useFileActions();
  const hasInput = item.kind === "tool" && item.rawInput.trim().length > 0;
  const itemImages = item.kind === "tool" && item.images ? item.images : [];
  const hasTextOutput = item.kind === "tool" && item.rawOutput.trim().length > 0;
  const hasOutput = hasTextOutput || itemImages.length > 0;
  // Default to "output" when a step produced images; otherwise keep "input" compact.
  const defaultTab: IOTab = hasInput && itemImages.length === 0 ? "input" : hasOutput ? "output" : "input";
  const [tab, setTab] = useState<IOTab>(defaultTab);
  const [tabTouched, setTabTouched] = useState(false);

  const formattedInput = useMemo(
    () => (item.kind === "tool" ? formatInputPayload(item.category, item.rawInput) : null),
    [item, resolvedLocale],
  );
  const outputDiff = useMemo(
    () => (item.kind === "tool" ? tryParseUnifiedDiff(item.rawOutput) : null),
    [item],
  );

  const iconStatusCls =
    item.kind === "tool"
      ? item.status === "error"
        ? " is-error"
        : item.status === "running"
          ? " is-running"
          : ""
      : item.running
        ? " is-running"
        : "";

  const targetPreview =
    item.kind === "thinking"
      ? isOpen
        ? ""
        : item.text.replace(/\s+/g, " ").trim()
      : item.target.trim() === item.verb.trim()
        ? ""
        : item.target;

  const triggerTitle =
    item.kind === "tool"
      ? (targetPreview ? `${item.verb} ${targetPreview}` : item.verb).slice(0, 500)
      : undefined;

  const outputTabLabel = outputDiff ? "Diff" : L("输出", "Output");
  const activeTab: IOTab =
    !tabTouched && item.kind === "tool" && item.status === "running" && hasTextOutput
      ? "all"
      : tab;
  const showInput = activeTab === "input" || activeTab === "all";
  const showOutput = activeTab === "output" || activeTab === "all";

  return (
    <div className={`ps-node${isOpen ? " is-open" : ""}`}>
      <div className="ps-row-head">
        <button
          type="button"
          className="ps-row-trigger"
          aria-expanded={isOpen}
          title={triggerTitle}
          onClick={onToggle}
        >
          <span className={`ps-row-icon${iconStatusCls}`}>
            <StepIcon item={item} />
          </span>
          <span className="ps-verb">{item.kind === "thinking" ? "Thinking" : item.verb}</span>
          {targetPreview && (
            <span className={`ps-target${item.kind === "thinking" ? " is-prose" : ""}`}>
              {targetPreview}
            </span>
          )}
        </button>

        <div className="ps-row-right">
          {isOpen && item.kind === "tool" && (
            <div className="ps-subtabs" role="tablist" aria-label={L("输入输出切换", "Switch input/output view")}>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "input"}
                className={`ps-subtab${activeTab === "input" ? " is-active" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setTabTouched(true);
                  setTab("input");
                }}
              >
                {L("输入", "Input")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "output"}
                className={`ps-subtab${activeTab === "output" ? " is-active" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setTabTouched(true);
                  setTab("output");
                }}
              >
                {outputTabLabel}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "all"}
                className={`ps-subtab${activeTab === "all" ? " is-active" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setTabTouched(true);
                  setTab("all");
                }}
              >
                {L("全部", "All")}
              </button>
            </div>
          )}

          {item.kind === "tool" && item.status === "running" && (
            <span className="ps-status-run">
              <WorkingIndicator size={11} />
              <span>{L("执行中", "Running")}</span>
              {silentHint && <span className="ps-status-silent">· {silentHint}</span>}
            </span>
          )}
          {item.kind === "tool" && item.status === "error" && (
            <span className="ps-status-err">
              {typeof item.exitCode === "number" ? `exit ${item.exitCode}` : L("出错", "Error")}
            </span>
          )}
          {((item.kind === "tool" && item.status === "ok") || item.kind === "thinking") &&
            Boolean(item.durationMs) && (
              <span className="ps-status-ok">{formatDuration(item.durationMs)}</span>
            )}

          <button
            type="button"
            className="ps-chev-btn"
            aria-expanded={isOpen}
            aria-label={isOpen ? L("收起步骤", "Collapse step") : L("展开步骤", "Expand step")}
            onClick={onToggle}
          >
            <ChevronRight size={12} className={`ps-chev${isOpen ? " is-open" : ""}`} />
          </button>
        </div>
      </div>

      {isOpen && (
        <div className="ps-body">
          {item.kind === "thinking" ? (
            <div className="ps-think-body">
              <MarkdownContent
                content={item.text}
                topicId={topicId}
                agents={agents}
                streaming={item.running}
                compact
                onOpenFile={onOpenFile}
                onOpenLightbox={onOpenLightbox}
              />
            </div>
          ) : (
            <>
              {showInput && formattedInput && (
                <div className="ps-io-section">
                  <div className="ps-io-head">
                    <span>{formattedInput.label}</span>
                    {hasInput && <CopyTextButton text={formattedInput.text} />}
                  </div>
                  {!hasInput ? (
                    <div className="ps-empty">{L("无输入参数", "No input")}</div>
                  ) : formattedInput.diff ? (
                    <>
                      {formattedInput.diffPath && (
                        <button
                          type="button"
                          className="ps-diff-meta"
                          title={L(
                            `点击打开 ${formattedInput.diffPath}（右键更多操作）`,
                            `Click to open ${formattedInput.diffPath} (right-click for more)`,
                          )}
                          onClick={() => onOpenFile(formattedInput.diffPath!)}
                          onContextMenu={(e) => {
                            fileActions?.openContextMenu(e, {
                              fileRef: formattedInput.diffPath!,
                            });
                          }}
                        >
                          {formattedInput.diffPath}
                        </button>
                      )}
                      <div className="ps-diff">
                        {formattedInput.diff.map((line, idx) => (
                          <div className={`ps-diff-line is-${line.kind}`} key={idx}>
                            {line.text}
                          </div>
                        ))}
                      </div>
                    </>
                  ) : (
                    <TruncatedPre
                      text={formattedInput.text}
                      className={formattedInput.isCmd ? "is-cmd" : ""}
                    />
                  )}
                </div>
              )}

              {showOutput && (
                <div className="ps-io-section">
                  <div className="ps-io-head">
                    <span>
                      {outputDiff
                        ? L("变更 Diff", "Diff")
                        : item.status === "error"
                          ? L("输出（含错误）", "Output (error)")
                          : item.status === "running" && hasTextOutput
                            ? L("实时输出（最新尾部）", "Live output (tail)")
                            : L("输出", "Output")}
                    </span>
                    {hasTextOutput && <CopyTextButton text={item.rawOutput} />}
                  </div>
                  {!hasOutput ? (
                    <div className="ps-empty">
                      {item.status === "running"
                        ? L("正在等待工具返回…", "Waiting for tool output…")
                        : L("暂无输出记录", "No output")}
                    </div>
                  ) : (
                    <>
                      {itemImages.length > 0 && (
                        <ToolImageGrid
                          images={itemImages}
                          compact
                          onOpenLightbox={onOpenLightbox}
                        />
                      )}
                      {hasTextOutput &&
                        (outputDiff ? (
                          <div className="ps-diff">
                            {outputDiff.map((line, idx) => (
                              <div className={`ps-diff-line is-${line.kind}`} key={idx}>
                                {line.text}
                              </div>
                            ))}
                          </div>
                        ) : (
                          <TruncatedPre
                            text={item.rawOutput}
                            className={item.status === "error" ? "is-err" : ""}
                          />
                        ))}
                    </>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export interface ProcessStepsProps {
  message: Message;
  topicId: string;
  agents: Agent[];
  drawerModelLine?: string;
  onOpenFile: (path: string) => void;
  onOpenLightbox?: (img: { src: string; alt?: string; fileRef?: string }) => void;
  eventsOverride?: ToolEvent[];
  includeLegacyThinking?: boolean;
  streamingOverride?: boolean;
  hasBodyAfter?: boolean;
  showFooterMeta?: boolean;
  elapsedMs?: number;
  silentHint?: string;
}

export const ProcessSteps = memo(function ProcessSteps({
  message,
  topicId,
  agents,
  drawerModelLine,
  onOpenFile,
  onOpenLightbox,
  eventsOverride,
  includeLegacyThinking = true,
  streamingOverride,
  hasBodyAfter,
  showFooterMeta = true,
  elapsedMs,
  silentHint,
}: ProcessStepsProps) {
  const { L, resolvedLocale } = useI18n();
  const [groupOpen, setGroupOpen] = useState(false);
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});

  const effectiveStatus =
    streamingOverride !== undefined
      ? streamingOverride
        ? "streaming"
        : "complete"
      : message.status;

  const items = useMemo(
    () =>
      buildProcessTimeline(
        eventsOverride !== undefined
          ? {
              thinking: includeLegacyThinking ? message.thinking : undefined,
              toolEvents: eventsOverride,
              status: effectiveStatus,
            }
          : message,
      ),
    [eventsOverride, includeLegacyThinking, effectiveStatus, message, resolvedLocale],
  );
  const groupImages = useMemo(() => {
    const out: ToolImage[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      if (item.kind !== "tool" || !item.images || item.images.length === 0) continue;
      for (const img of item.images) {
        if (!img.url || seen.has(img.url)) continue;
        seen.add(img.url);
        out.push(img);
      }
    }
    return out;
  }, [items]);

  if (items.length === 0) return null;

  const isStreaming = effectiveStatus === "streaming";
  const hasBodyContent = hasBodyAfter ?? message.content.trim().length > 0;
  const summary = summarizeProcessTimeline(items, isStreaming, hasBodyContent, elapsedMs);
  let runningTool: Extract<ProcessItem, { kind: "tool" }> | null = null;
  for (const item of items) {
    if (item.kind === "tool" && item.status === "running") {
      runningTool = item;
    }
  }
  const collapsedLiveTail =
    summary.live && !groupOpen && runningTool?.rawOutput
      ? clipLivePreviewLines(runningTool.rawOutput)
      : "";

  const inTok = message.usage?.inputTokens ?? 0;
  const outTok = message.usage?.outputTokens ?? 0;
  const hasUsage = Boolean(message.usage && (inTok || outTok));

  const toggleStep = (id: string) => {
    setExpandedSteps((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div className="ps-wrap">
      <button
        type="button"
        className={`ps-summary${summary.live ? " is-live" : ""}`}
        aria-expanded={groupOpen}
        onClick={() => setGroupOpen((v) => !v)}
      >
        <ChevronRight size={13} className={`ps-chev${groupOpen ? " is-open" : ""}`} />
        {summary.live && <WorkingIndicator size={11} />}
        <span className="ps-summary-text">{summary.text}</span>
        {summary.live && silentHint && (
          <span className="ps-summary-silent">{silentHint}</span>
        )}
        {summary.meta && <span className="ps-summary-meta">{summary.meta}</span>}
      </button>

      {collapsedLiveTail && (
        <pre className="ps-live-tail" aria-label={L("工具实时输出预览", "Live tool output preview")}>
          {collapsedLiveTail}
        </pre>
      )}

      {groupImages.length > 0 && (
        <ToolImageGrid images={groupImages} onOpenLightbox={onOpenLightbox} />
      )}

      {groupOpen && (
        <div className="ps-list">
          {items.map((item) => (
            <ProcessStepRow
              key={item.id}
              item={item}
              isOpen={Boolean(expandedSteps[item.id])}
              onToggle={() => toggleStep(item.id)}
              topicId={topicId}
              agents={agents}
              silentHint={
                summary.live && runningTool && item.id === runningTool.id ? silentHint : undefined
              }
              onOpenFile={onOpenFile}
              onOpenLightbox={onOpenLightbox}
            />
          ))}
          {showFooterMeta && (drawerModelLine || hasUsage) && (
            <div className="ps-footer-meta">
              {drawerModelLine && <span>{drawerModelLine}</span>}
              {drawerModelLine && hasUsage && <span aria-hidden="true">·</span>}
              {hasUsage && (
                <span>
                  {L(
                    `输入 ${inTok.toLocaleString()} / 输出 ${outTok.toLocaleString()} tokens`,
                    `In ${inTok.toLocaleString()} / Out ${outTok.toLocaleString()} tokens`,
                  )}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
