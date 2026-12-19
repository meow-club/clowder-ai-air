import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useI18n } from "../lib/i18n";
import { FOLD_HEIGHT, messageFold } from "../lib/messageFold";
import "./CollapsibleMessageBody.css";

interface Props {
  blockKey: string;
  overrides: Map<string, boolean>;
  settled: boolean;
  streaming: boolean;
  currentTurn: boolean;
  searchHit: boolean;
  onToggle: () => void;
  children: ReactNode;
}

export function CollapsibleMessageBody({
  blockKey, overrides, settled, streaming, currentTurn, searchHit, onToggle, children,
}: Props) {
  const { L } = useI18n();
  const id = useId();
  const content = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const [override, setOverride] = useState(() => overrides.get(blockKey));
  const [keepOpen, setKeepOpen] = useState(streaming);

  useLayoutEffect(() => {
    if (streaming) setKeepOpen(true);
    else if (!currentTurn) setKeepOpen(false);
  }, [currentTurn, streaming]);

  useLayoutEffect(() => {
    if (searchHit) {
      overrides.set(blockKey, true);
      setOverride(true);
    }
  }, [searchHit, overrides, blockKey]);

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

  const mode = messageFold(height, settled, keepOpen && currentTurn, searchHit || override);
  const folded = mode === "collapsed";
  const toggle = () => {
    onToggle();
    overrides.set(blockKey, folded);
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
      {mode !== "plain" && (
        <button type="button" className="reply-toggle" aria-expanded={!folded}
          aria-controls={id} onClick={toggle}>
          {folded ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
          {folded ? L("展开全部", "Expand all") : L("收起", "Collapse")}
        </button>
      )}
    </div>
  );
}
