import { useEffect, useState, type RefObject } from "react";
import { CHAT_WIDTH_SPEC as spec, writeSavedPaneWidth } from "../lib/paneWidth";
import { PaneResizer } from "./PaneResizer";
import "./ReadingHandles.css";

interface Props {
  timeline: RefObject<HTMLDivElement | null>;
  preference: number;
  onCommit: (width: number) => void;
  onScrollIntent: () => void;
}

export function ReadingHandles({ timeline, preference, onCommit, onScrollIntent }: Props) {
  const [max, setMax] = useState(0);
  useEffect(() => {
    const el = timeline.current!;
    const col = el.closest<HTMLElement>(".chat-col")!;
    const observer = new ResizeObserver(([entry]) => {
      const available = Math.min(spec.maxWidth, Math.floor(entry.contentRect.width));
      col.style.setProperty("--reading-limit", available + "px");
      setMax(available);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      col.style.removeProperty("--reading-limit");
      col.style.removeProperty("--reading-preview");
    };
  }, [timeline]);

  if (max <= spec.minWidth) return null;
  const preview = (width: number) =>
    timeline.current?.closest<HTMLElement>(".chat-col")?.style.setProperty("--reading-preview", width + "px");
  const commit = (width: number) => {
    timeline.current?.closest<HTMLElement>(".chat-col")?.style.removeProperty("--reading-preview");
    onCommit(writeSavedPaneWidth(spec, width));
  };
  return (
    <div className="reading-handles" onWheel={(event) => {
      if (event.ctrlKey) return;
      const el = timeline.current!;
      onScrollIntent();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientHeight : 1;
      el.scrollBy(0, event.deltaY * unit);
    }}>
      {(["left", "right"] as const).map(side => (
        <PaneResizer
          key={side}
          side={side}
          variant="reading"
          label={side === "left" ? "?????????" : "?????????"}
          width={Math.min(preference, max)}
          minWidth={spec.minWidth}
          maxWidth={max}
          defaultWidth={spec.defaultWidth}
          onChange={preview}
          onCommit={commit}
          onReset={() => commit(spec.defaultWidth)}
        />
      ))}
    </div>
  );
}
