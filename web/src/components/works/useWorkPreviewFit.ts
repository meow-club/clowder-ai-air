import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { WorkKind } from "../../lib/api";
import {
  buildWorkPreviewSrcDoc,
  mergeDetectedWideWidth,
  parseWorkPreviewMetrics,
  resolveWorkPreviewFit,
  type WorkPreviewFitMode,
} from "../../lib/workPreviewFit";

interface UseWorkPreviewFitArgs {
  workId: string;
  workKind?: WorkKind;
  activeWorkId?: string;
  activeVersion?: number;
  htmlMode: "preview" | "source";
  shouldProbeHtml: boolean;
  textContent: string | null;
  resetKey: string;
}

export function useWorkPreviewFit({
  workId,
  workKind,
  activeWorkId,
  activeVersion,
  htmlMode,
  shouldProbeHtml,
  textContent,
  resetKey,
}: UseWorkPreviewFitArgs) {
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

  useEffect(() => {
    setFitMode("auto");
    setFitMenuOpen(false);
    setDetectedWideWidth(null);
    setMeasuredHeight(0);
    setFitHintDismissed(false);
  }, [workId, resetKey]);

  useEffect(() => {
    setDetectedWideWidth(null);
    setMeasuredHeight(0);
    setFitHintDismissed(false);
  }, [activeWorkId, activeVersion]);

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
  }, [windowExpanded, activeWorkId, activeVersion, htmlMode]);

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

  useEffect(() => {
    if (workKind !== "html" || htmlMode !== "preview") return;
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
  }, [workKind, htmlMode, htmlFrameId]);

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

  const toggleWindowExpanded = () => {
    setFitMenuOpen(false);
    setWindowExpanded((prev) => !prev);
  };

  const selectFitMode = (next: WorkPreviewFitMode) => {
    setFitMode(next);
    setFitMenuOpen(false);
    setFitHintDismissed(false);
  };

  return {
    stageRef,
    htmlIframeRef,
    fitBtnRef,
    fitMenuRef,
    windowExpanded,
    setWindowExpanded,
    desktopTopInset,
    fitMode,
    fitMenuOpen,
    setFitMenuOpen,
    fitMenuPos,
    fitHintDismissed,
    setFitHintDismissed,
    htmlFit,
    htmlPreviewSrcDoc,
    toggleWindowExpanded,
    selectFitMode,
  };
}
