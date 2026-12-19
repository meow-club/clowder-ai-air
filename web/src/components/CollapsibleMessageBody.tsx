import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useI18n } from "../lib/i18n";
import {
  DEFAULT_REPLY_FOLD_MODE,
  FOLD_HEIGHT,
  getSessionFoldOverride,
  messageFold,
  setSessionFoldOverride,
  type ReplyFoldMode,
} from "../lib/messageFold";
import "./CollapsibleMessageBody.css";

interface Props {
  blockKey: string;
  foldMode?: ReplyFoldMode;
  settled: boolean;
  streaming: boolean;
  currentTurn: boolean;
  firstView?: boolean;
  searchHit: boolean;
  onToggle: () => void;
  footerSlot?: ReactNode;
  children: ReactNode;
}

export function CollapsibleMessageBody({
  blockKey,
  foldMode = DEFAULT_REPLY_FOLD_MODE,
  settled,
  streaming,
  currentTurn,
  firstView = false,
  searchHit,
  onToggle,
  footerSlot,
  children,
}: Props) {
  const { L } = useI18n();
  const id = useId();
  const content = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const [override, setOverride] = useState(() => getSessionFoldOverride(blockKey));
  const [keepOpen, setKeepOpen] = useState(streaming || firstView);

  const prevSyncRef = useRef({ blockKey, foldMode });
  useLayoutEffect(() => {
    if (
      prevSyncRef.current.blockKey === blockKey &&
      prevSyncRef.current.foldMode === foldMode
    ) {
      return;
    }
    prevSyncRef.current = { blockKey, foldMode };
    setOverride(getSessionFoldOverride(blockKey));
  }, [blockKey, foldMode]);

  useLayoutEffect(() => {
    if (streaming || firstView) setKeepOpen(true);
    else if (!currentTurn) setKeepOpen(false);
  }, [currentTurn, firstView, streaming]);

  useLayoutEffect(() => {
    if (searchHit) {
      setSessionFoldOverride(blockKey, true);
      setOverride(true);
    }
  }, [searchHit, blockKey]);

  useLayoutEffect(() => {
    if (!settled) return;
    const el = content.current;
    if (!el) return;
    let timer: number | undefined;
    const measure = () => {
      window.clearTimeout(timer);
      if (document.body.classList.contains("is-col-resizing")) {
        timer = window.setTimeout(measure, 100);
        return;
      }
      setHeight(el.offsetHeight);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, [settled]);

  const effectiveOverride = override ?? (searchHit ? true : undefined);
  const mode = messageFold(height, settled, keepOpen && currentTurn, effectiveOverride, foldMode);
  const folded = mode === "collapsed";
  const expanded = mode === "expanded";
  const toggle = () => {
    onToggle();
    setSessionFoldOverride(blockKey, folded);
    setOverride(folded);
    if (folded) return;
    const el = content.current;
    if (!el) return;
    const row = el.closest("[data-scroll-anchor]") ?? el;
    const timeline = el.closest(".timeline");
    if (timeline) {
      const offset = row.getBoundingClientRect().top - timeline.getBoundingClientRect().top - 12;
      if (offset < 0) timeline.scrollTop += offset;
    }
  };

  return (
    <>
      <div className="reply-fold">
        <div id={id} className={folded ? "reply-clipped" : undefined}
          style={folded ? { maxHeight: FOLD_HEIGHT } : undefined}
          onFocusCapture={(event) => {
            // Reveal clipped links and controls reached by keyboard navigation.
            if (folded && event.target.matches(":focus-visible") && event.target.getBoundingClientRect().bottom >
              event.currentTarget.getBoundingClientRect().bottom - 44) toggle();
          }}>
          <div ref={content} className="reply-natural">{children}</div>
        </div>
        {folded && (
          <button
            type="button"
            className="reply-fade-zone"
            aria-expanded={false}
            aria-controls={id}
            onClick={toggle}
          >
            <span className="reply-fade-pill">
              <ChevronDown size={13.5} />
              <span>{L("展开全部", "Expand all")}</span>
            </span>
          </button>
        )}
      </div>
      {footerSlot ? (
        <div className="msg-footer">
          {footerSlot}
          {expanded && (
            <button
              type="button"
              className="reply-collapse-btn"
              aria-expanded={true}
              aria-controls={id}
              onClick={toggle}
            >
              <ChevronUp size={13.5} />
              <span>{L("收起", "Collapse")}</span>
            </button>
          )}
        </div>
      ) : expanded ? (
        <div className="reply-collapse-row">
          <button
            type="button"
            className="reply-collapse-btn"
            aria-expanded={true}
            aria-controls={id}
            onClick={toggle}
          >
            <ChevronUp size={13.5} />
            <span>{L("收起", "Collapse")}</span>
          </button>
        </div>
      ) : null}
    </>
  );
}
