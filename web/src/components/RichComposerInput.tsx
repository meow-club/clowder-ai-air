import {
  Bell,
  FileCode2,
  FileText,
  Film,
  Folder,
  Globe,
  Hash,
  Image as ImageIcon,
  Layers,
  MessageCircle,
  Music,
  Users,
} from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { Agent, CatCafePreset, Work } from "../lib/api";
import {
  GROUP_DISPLAY_LABELS,
  MODE_DISPLAY_LABELS,
  composerUrlRanges,
  tokenizeComposerHighlights,
  type HighlightKind,
  type HighlightSegment,
} from "../lib/composerHighlight";
import { isImeComposing } from "../lib/ime";
import { tr, useI18n } from "../lib/i18n";
import {
  domChipsMatch,
  findDomPointForOffset,
  findAdjacentChipRangeForDelete,
  getTextOffsetsFromSelection,
  serializeEditorDom,
  setSelectionFromTextOffsets,
} from "../lib/richEditorDom";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";

export interface RichComposerHandle {
  focus: () => void;
  blur: () => void;
  readonly value: string;
  getSelection: () => { start: number; end: number };
  setSelectionRange: (start: number, end: number, options?: { focus?: boolean }) => void;
  insertTextAtSelection: (text: string, range?: { start: number; end: number }) => void;
}

interface PillHost {
  id: string;
  el: HTMLSpanElement;
  seg: HighlightSegment;
}

const PILL_CLASS_BY_KIND: Record<Exclude<HighlightKind, "plain">, string> = {
  mention: "composer-pill is-mention",
  group: "composer-pill is-group",
  mode: "composer-pill is-mode",
  file: "composer-pill is-file",
  work: "composer-pill is-work",
  topic: "composer-pill is-topic",
  loop: "composer-pill is-loop",
};

function renderWorkPillIcon(work?: Work) {
  if (!work) return <Layers size={12} className="composer-pill-ico" />;
  if (work.kind === "html") return <Globe size={12} className="composer-pill-ico" />;
  if (work.kind === "image") return <ImageIcon size={12} className="composer-pill-ico" />;
  if (work.kind === "doc") return <FileText size={12} className="composer-pill-ico" />;
  if (work.kind === "media") {
    return work.latest?.mimeType.startsWith("audio/") ? (
      <Music size={12} className="composer-pill-ico" />
    ) : (
      <Film size={12} className="composer-pill-ico" />
    );
  }
  return <Layers size={12} className="composer-pill-ico" />;
}

function renderPillInner(seg: HighlightSegment) {
  if (seg.kind === "mention" && seg.agent) {
    return (
      <>
        <AgentAvatar agent={seg.agent} size={AVATAR_SIZE.inline} />
        <span className="composer-pill-label">
          {seg.agent.displayName || seg.agent.name}
        </span>
      </>
    );
  }
  if (seg.kind === "group") {
    const key = seg.text.slice(1).toLowerCase();
    return (
      <>
        <Users size={12} className="composer-pill-ico" />
        <span className="composer-pill-label">{GROUP_DISPLAY_LABELS[key] ?? seg.text}</span>
      </>
    );
  }
  if (seg.kind === "mode") {
    const key = seg.text.slice(1).toLowerCase();
    return (
      <>
        <Hash size={11.5} className="composer-pill-ico" />
        <span className="composer-pill-label">{MODE_DISPLAY_LABELS[key] ?? seg.text.slice(1)}</span>
      </>
    );
  }
  if (seg.kind === "file") {
    return (
      <>
        {seg.fileRef?.isDir ? (
          <Folder size={12} className="composer-pill-ico" />
        ) : (
          <FileCode2 size={12} className="composer-pill-ico" />
        )}
        <span className="composer-pill-label">{seg.fileLabel ?? seg.text.slice(1, -1)}</span>
      </>
    );
  }
  if (seg.kind === "work" && seg.workRef) {
    const ver = seg.workRef.version ?? seg.work?.latestVersion;
    return (
      <>
        {renderWorkPillIcon(seg.work)}
        <span className="composer-pill-label">{seg.workLabel ?? seg.workRef.slug}</span>
        {ver !== undefined && ver > 0 && (
          <span className="composer-pill-ver">v{ver}</span>
        )}
      </>
    );
  }
  if (seg.kind === "topic" && seg.topicRef) {
    return (
      <>
        <MessageCircle size={12.5} className="composer-pill-ico" />
        <span className="composer-pill-label">{seg.topicLabel ?? seg.topicRef.topicId}</span>
      </>
    );
  }
  if (seg.kind === "loop" && seg.loopRef) {
    return (
      <>
        <Bell size={11.5} className="composer-pill-ico" />
        <span className="composer-pill-label">{seg.loopLabel ?? seg.loopRef.loopId}</span>
      </>
    );
  }
  return <span className="composer-pill-label">{seg.text}</span>;
}

function pillTitle(seg: HighlightSegment): string {
  if (seg.kind === "mention" && seg.agent) {
    return tr(
      `@${seg.agent.name}（Backspace 整颗删除）`,
      `@${seg.agent.name} (Backspace to remove)`,
    );
  }
  if (seg.kind === "file" && seg.fileRef) {
    return seg.fileRef.raw;
  }
  if (seg.kind === "work" && seg.workRef) {
    const ver = seg.workRef.version ? ` v${seg.workRef.version}` : "";
    return seg.work
      ? tr(
          `作品「${seg.work.title}」(${seg.workRef.slug}${ver})（Backspace 整颗删除）`,
          `Work "${seg.work.title}" (${seg.workRef.slug}${ver}) (Backspace to remove)`,
        )
      : tr(
          `作品 ${seg.workRef.slug}${ver}（Backspace 整颗删除）`,
          `Work ${seg.workRef.slug}${ver} (Backspace to remove)`,
        );
  }
  if (seg.kind === "topic" && seg.topicRef) {
    return seg.topicLabel
      ? tr(
          `话题「${seg.topicLabel}」(${seg.topicRef.raw})（Backspace 整颗删除）`,
          `Topic "${seg.topicLabel}" (${seg.topicRef.raw}) (Backspace to remove)`,
        )
      : tr(
          `${seg.topicRef.raw}（Backspace 整颗删除）`,
          `${seg.topicRef.raw} (Backspace to remove)`,
        );
  }
  if (seg.kind === "loop" && seg.loopRef) {
    return seg.loopLabel
      ? tr(
          `挂念「${seg.loopLabel}」（Backspace 整颗删除）`,
          `Follow-up "${seg.loopLabel}" (Backspace to remove)`,
        )
      : tr(
          `${seg.loopRef.raw}（Backspace 整颗删除）`,
          `${seg.loopRef.raw} (Backspace to remove)`,
        );
  }
  return seg.text;
}

interface RichComposerInputProps {
  value: string;
  placeholder: string;
  placeholderContent?: ReactNode;
  className: string;
  autoFocus?: boolean;
  agents: Agent[];
  presets: CatCafePreset[];
  works?: readonly Work[];
  topicTitles?: ReadonlyMap<string, string>;
  loopTitles?: ReadonlyMap<string, string>;
  onChange: (nextText: string) => void;
  onSelectionChange: (sel: { start: number; end: number }) => void;
  onFocusChange: (focused: boolean) => void;
  onCompositionStateChange: (composing: boolean, justEnded: boolean) => void;
  onPasteFilesOrLongText: (e: ClipboardEvent<HTMLDivElement>) => boolean;
  onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
}

export const RichComposerInput = forwardRef<RichComposerHandle, RichComposerInputProps>(
  function RichComposerInput(
    {
      value,
      placeholder,
      placeholderContent,
      className,
      autoFocus = false,
      agents,
      presets,
      works = [],
      topicTitles,
      loopTitles,
      onChange,
      onSelectionChange,
      onFocusChange,
      onCompositionStateChange,
      onPasteFilesOrLongText,
      onKeyDown,
    },
    ref,
  ) {
    const { resolvedLocale } = useI18n();
    const urlHighlight = "composer-url-" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
    const editorRef = useRef<HTMLDivElement>(null);
    const [pillHosts, setPillHosts] = useState<PillHost[]>([]);
    const [caretTick, setCaretTick] = useState(0);

    const valueRef = useRef(value);
    valueRef.current = value;

    const agentsRef = useRef(agents);
    agentsRef.current = agents;
    const presetsRef = useRef(presets);
    presetsRef.current = presets;

    const composingRef = useRef(false);
    const justEndedRef = useRef(false);
    const justEndedTimerRef = useRef<number | null>(null);
    const pendingSelectionRef = useRef<{ start: number; end: number; focus: boolean } | null>(
      null,
    );
    const lastSelectionRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
    const focusedRef = useRef(false);

    const readLiveSelection = useCallback((): { start: number; end: number } => {
      const root = editorRef.current;
      if (root) {
        const offsets = getTextOffsetsFromSelection(root);
        if (offsets) {
          lastSelectionRef.current = offsets;
          return offsets;
        }
      }
      return lastSelectionRef.current;
    }, []);

    const syncSelectionNow = useCallback(() => {
      const root = editorRef.current;
      if (!root) return;
      const offsets = getTextOffsetsFromSelection(root);
      if (offsets) {
        const prev = lastSelectionRef.current;
        if (offsets.start === prev.start && offsets.end === prev.end) {
          return;
        }
        lastSelectionRef.current = offsets;
        onSelectionChange(offsets);
        setCaretTick((t) => (t + 1) & 0x7fffffff);
      }
    }, [onSelectionChange]);

    const replaceTextRange = useCallback(
      (start: number, end: number, insertText: string) => {
        const cur = valueRef.current;
        const clampedStart = Math.max(0, Math.min(start, cur.length));
        const clampedEnd = Math.max(clampedStart, Math.min(end, cur.length));
        const nextText = `${cur.slice(0, clampedStart)}${insertText}${cur.slice(clampedEnd)}`;
        const nextCaret = clampedStart + insertText.length;
        pendingSelectionRef.current = { start: nextCaret, end: nextCaret, focus: true };
        lastSelectionRef.current = { start: nextCaret, end: nextCaret };
        onChange(nextText);
        onSelectionChange({ start: nextCaret, end: nextCaret });
      },
      [onChange, onSelectionChange],
    );

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          const el = editorRef.current;
          if (!el) return;
          el.focus();
          focusedRef.current = true;
          if (!getTextOffsetsFromSelection(el)) {
            const endPos = valueRef.current.length;
            setSelectionFromTextOffsets(el, endPos, endPos);
            lastSelectionRef.current = { start: endPos, end: endPos };
            onSelectionChange(lastSelectionRef.current);
          }
        },
        blur: () => {
          editorRef.current?.blur();
        },
        get value() {
          return valueRef.current;
        },
        getSelection: () => readLiveSelection(),
        setSelectionRange: (start: number, end: number, options?: { focus?: boolean }) => {
          const shouldFocus = options?.focus ?? true;
          const clampedStart = Math.max(0, Math.min(start, valueRef.current.length));
          const clampedEnd = Math.max(clampedStart, Math.min(end, valueRef.current.length));
          pendingSelectionRef.current = {
            start: clampedStart,
            end: clampedEnd,
            focus: shouldFocus,
          };
          lastSelectionRef.current = { start: clampedStart, end: clampedEnd };
          const root = editorRef.current;
          if (root && serializeEditorDom(root) === valueRef.current) {
            if (shouldFocus) root.focus();
            setSelectionFromTextOffsets(root, clampedStart, clampedEnd);
            pendingSelectionRef.current = null;
            onSelectionChange({ start: clampedStart, end: clampedEnd });
            setCaretTick((t) => (t + 1) & 0x7fffffff);
          }
        },
        insertTextAtSelection: (insertText: string, range?: { start: number; end: number }) => {
          const sel = range ?? readLiveSelection();
          replaceTextRange(sel.start, sel.end, insertText);
        },
      }),
      [readLiveSelection, replaceTextRange, onSelectionChange],
    );

    useEffect(() => {
      if (autoFocus && editorRef.current) {
        editorRef.current.focus();
        focusedRef.current = true;
      }
      return () => {
        if (justEndedTimerRef.current !== null) {
          window.clearTimeout(justEndedTimerRef.current);
        }
      };
    }, [autoFocus]);

    // Synchronize DOM structure (plain text, <br>, and atomic pill spans) whenever
    // `value`, agents/presets, or caret exit from an active token warrants rebuilding.
    useLayoutEffect(() => {
      const root = editorRef.current;
      if (!root || composingRef.current) return;

      const pending = pendingSelectionRef.current;
      const liveSel = pending
        ? { start: pending.start, end: pending.end }
        : focusedRef.current
          ? (getTextOffsetsFromSelection(root) ?? lastSelectionRef.current)
          : undefined;
      const activeCaret =
        liveSel && liveSel.start === liveSel.end ? liveSel.start : undefined;

      const segments = tokenizeComposerHighlights(
        value,
        agents,
        presets,
        activeCaret,
        works,
        topicTitles,
        loopTitles,
      );
      const chipSegments = segments.filter((s) => s.isChip);
      const expectedTokens = chipSegments.map((s) => s.text);

      if (domChipsMatch(root, expectedTokens, value)) {
        // Refresh portal metadata in-place (e.g. when `works`, `topicTitles`, or `loopTitles` resolves asynchronously)
        // without tearing down the contentEditable DOM or disturbing the caret.
        setPillHosts((prev) => {
          if (prev.length !== chipSegments.length) return prev;
          let changed = false;
          const updated = prev.map((host, idx) => {
            const nextSeg = chipSegments[idx];
            if (
              host.seg.workLabel === nextSeg.workLabel &&
              host.seg.work?.kind === nextSeg.work?.kind &&
              host.seg.work?.latestVersion === nextSeg.work?.latestVersion &&
              host.seg.topicLabel === nextSeg.topicLabel &&
              host.seg.loopLabel === nextSeg.loopLabel &&
              host.seg.agent?.displayName === nextSeg.agent?.displayName &&
              host.seg.agent?.avatar === nextSeg.agent?.avatar &&
              host.el.title === pillTitle(nextSeg)
            ) {
              return host;
            }
            changed = true;
            host.el.title = pillTitle(nextSeg);
            return { ...host, seg: nextSeg };
          });
          return changed ? updated : prev;
        });
        if (pending) {
          pendingSelectionRef.current = null;
          if (pending.focus) root.focus();
          setSelectionFromTextOffsets(root, pending.start, pending.end);
          lastSelectionRef.current = { start: pending.start, end: pending.end };
          onSelectionChange({ start: pending.start, end: pending.end });
        }
        return;
      }

      const frag = document.createDocumentFragment();
      const nextHosts: PillHost[] = [];

      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (!seg.isChip || seg.kind === "plain") {
          const lines = seg.text.split("\n");
          for (let li = 0; li < lines.length; li++) {
            if (lines[li].length > 0) {
              frag.appendChild(document.createTextNode(lines[li]));
            }
            if (li < lines.length - 1) {
              frag.appendChild(document.createElement("br"));
            }
          }
          continue;
        }

        const span = document.createElement("span");
        span.contentEditable = "false";
        span.className = PILL_CLASS_BY_KIND[seg.kind];
        span.setAttribute("data-token", seg.text);
        span.title = pillTitle(seg);
        if (seg.color) {
          (span.style as CSSProperties & { setProperty: (k: string, v: string) => void }).setProperty(
            "--pill-color",
            seg.color,
          );
        }
        frag.appendChild(span);
        nextHosts.push({
          id: `pill-${i}-${seg.start}-${seg.text}`,
          el: span,
          seg,
        });
      }

      if (value.endsWith("\n")) {
        const trailingBr = document.createElement("br");
        trailingBr.setAttribute("data-trailing-br", "true");
        frag.appendChild(trailingBr);
      }

      root.replaceChildren(frag);
      setPillHosts(nextHosts);

      const restoreTarget = pending
        ? { start: pending.start, end: pending.end, focus: pending.focus }
        : focusedRef.current && liveSel
          ? {
              start: Math.min(liveSel.start, value.length),
              end: Math.min(liveSel.end, value.length),
              focus: false,
            }
          : null;

      pendingSelectionRef.current = null;
      if (restoreTarget) {
        if (restoreTarget.focus) root.focus();
        setSelectionFromTextOffsets(root, restoreTarget.start, restoreTarget.end);
        lastSelectionRef.current = {
          start: restoreTarget.start,
          end: restoreTarget.end,
        };
        onSelectionChange(lastSelectionRef.current);
      }
    }, [value, agents, presets, works, topicTitles, loopTitles, caretTick, onSelectionChange, resolvedLocale]);

    // Run after both the in-place chip refresh and the DOM rebuild.
    useLayoutEffect(() => {
      const root = editorRef.current;
      const registry = globalThis.CSS?.highlights;
      if (!root || composingRef.current || !registry || typeof Highlight === "undefined") return;
      const highlight = new Highlight();
      for (const { start, end } of composerUrlRanges(value)) {
        const from = findDomPointForOffset(root, start);
        const to = findDomPointForOffset(root, end);
        const range = document.createRange();
        range.setStart(from.container, from.offset);
        range.setEnd(to.container, to.offset);
        highlight.add(range);
      }
      if (highlight.size) registry.set(urlHighlight, highlight);
      return () => { registry.delete(urlHighlight); };
    }, [urlHighlight, value, agents, presets, works, topicTitles, loopTitles, caretTick, onSelectionChange, resolvedLocale]);

    const handleInput = () => {
      const root = editorRef.current;
      if (!root) return;

      // Clear lone browser-injected <br> when empty so CSS :empty placeholder renders.
      if (
        root.childNodes.length === 1 &&
        root.firstChild?.nodeName === "BR" &&
        !composingRef.current
      ) {
        root.replaceChildren();
        setPillHosts([]);
      }

      const nextText = serializeEditorDom(root);
      const offsets = getTextOffsetsFromSelection(root);
      if (offsets) {
        lastSelectionRef.current = offsets;
        onSelectionChange(offsets);
      }
      if (nextText !== valueRef.current) {
        onChange(nextText);
      } else {
        setCaretTick((t) => (t + 1) & 0x7fffffff);
      }
    };

    const handleCopyOrCut = (e: ClipboardEvent<HTMLDivElement>, isCut: boolean) => {
      const root = editorRef.current;
      if (!root) return;
      const sel = getTextOffsetsFromSelection(root);
      if (!sel || sel.start === sel.end) return;
      const selected = valueRef.current.slice(sel.start, sel.end);
      e.clipboardData.setData("text/plain", selected);
      e.preventDefault();
      if (isCut) {
        replaceTextRange(sel.start, sel.end, "");
      }
    };

    const hasRichPlaceholder = Boolean(placeholderContent);

    return (
      <>
        <style>{`::highlight(${urlHighlight}) { color: var(--blue-hover); }`}</style>
        <div className="rich-composer-field">
          <div
            ref={editorRef}
            role="textbox"
            aria-multiline="true"
            aria-label={placeholder}
            contentEditable
            suppressContentEditableWarning
            spellCheck
            className={`rich-composer-editor ${className}${hasRichPlaceholder ? " has-rich-placeholder" : ""}`}
            data-placeholder={placeholder}
          onFocus={() => {
            focusedRef.current = true;
            onFocusChange(true);
            syncSelectionNow();
          }}
          onBlur={() => {
            focusedRef.current = false;
            onFocusChange(false);
            setCaretTick((t) => (t + 1) & 0x7fffffff);
          }}
          onCompositionStart={() => {
            focusedRef.current = true;
            composingRef.current = true;
            globalThis.CSS?.highlights?.delete(urlHighlight);
            justEndedRef.current = false;
            onFocusChange(true);
            onCompositionStateChange(true, false);
          }}
          onCompositionEnd={() => {
            focusedRef.current = true;
            composingRef.current = false;
            justEndedRef.current = true;
            if (justEndedTimerRef.current !== null) {
              window.clearTimeout(justEndedTimerRef.current);
            }
            justEndedTimerRef.current = window.setTimeout(() => {
              justEndedTimerRef.current = null;
              justEndedRef.current = false;
              onCompositionStateChange(false, false);
            }, 0);
            onCompositionStateChange(false, true);
            handleInput();
          }}
          onInput={handleInput}
          onClick={() => {
            focusedRef.current = true;
            onFocusChange(true);
            syncSelectionNow();
          }}
          onKeyUp={syncSelectionNow}
          onSelect={syncSelectionNow}
          onCopy={(e) => handleCopyOrCut(e, false)}
          onCut={(e) => handleCopyOrCut(e, true)}
          onPaste={(e) => {
            if (onPasteFilesOrLongText(e)) {
              return;
            }
            const plain = e.clipboardData.getData("text/plain");
            e.preventDefault();
            if (plain) {
              const sel = readLiveSelection();
              replaceTextRange(sel.start, sel.end, plain.replace(/\r\n/g, "\n"));
            }
          }}
          onKeyDown={(e) => {
            if (isImeComposing(e, composingRef.current, justEndedRef.current)) {
              return;
            }
            if (e.key === "Backspace" || e.key === "Delete") {
              const root = editorRef.current;
              if (root) {
                const chipRange = findAdjacentChipRangeForDelete(
                  root,
                  e.key === "Backspace" ? "backward" : "forward",
                );
                if (chipRange) {
                  e.preventDefault();
                  replaceTextRange(chipRange.start, chipRange.end, "");
                  return;
                }
              }
            }
            if (e.key === "Enter" && e.shiftKey) {
              e.preventDefault();
              const sel = readLiveSelection();
              replaceTextRange(sel.start, sel.end, "\n");
              return;
            }
            onKeyDown(e);
          }}
        />
          {hasRichPlaceholder && (
            <div className={`rich-composer-placeholder ${className}`} aria-hidden="true">
              {placeholderContent}
            </div>
          )}
        </div>
        {pillHosts.map((host) =>
          createPortal(renderPillInner(host.seg), host.el, host.id),
        )}
      </>
    );
  },
);
