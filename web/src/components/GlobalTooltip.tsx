import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ReturnKeyIcon } from "./ReturnKeyIcon";
import {
  TOOLTIP_COOLDOWN_MS,
  TOOLTIP_SHOW_DELAY_MS,
  TOOLTIP_WARM_DELAY_MS,
  computeTooltipPosition,
  parseTooltipContent,
  shouldInterceptTooltipElement,
} from "../lib/tooltip";
import "./GlobalTooltip.css";

interface ActiveTooltipState {
  text: string;
  visible: boolean;
}

function renderTooltipKbd(kbd: string) {
  if (!kbd.includes("↵")) return kbd;
  const parts = kbd.split("↵");
  return parts.map((part, idx) => (
    <span key={idx} className="clowder-tooltip-kbd-seg">
      {part}
      {idx < parts.length - 1 && <ReturnKeyIcon size={10.5} />}
    </span>
  ));
}

export function GlobalTooltip() {
  const [tipState, setTipState] = useState<ActiveTooltipState>({
    text: "",
    visible: false,
  });

  const tipRef = useRef<HTMLDivElement | null>(null);
  const activeElRef = useRef<Element | null>(null);
  const stashedTitlesRef = useRef(new WeakMap<Element, string>());
  const showTimerRef = useRef<number | null>(null);
  const coolTimerRef = useRef<number | null>(null);
  const isWarmRef = useRef(false);
  const observerRef = useRef<MutationObserver | null>(null);
  const visibleRef = useRef(false);

  const parsed = useMemo(() => parseTooltipContent(tipState.text), [tipState.text]);

  useEffect(() => {
    visibleRef.current = tipState.visible;
  }, [tipState.visible]);

  const reposition = () => {
    const tipEl = tipRef.current;
    const anchor = activeElRef.current;
    if (!tipEl || !anchor || !anchor.isConnected) return false;
    const anchorRect = anchor.getBoundingClientRect();
    if (anchorRect.width === 0 && anchorRect.height === 0) return false;
    const tipRect = tipEl.getBoundingClientRect();
    if (tipRect.width === 0 && tipRect.height === 0) return false;
    const pos = computeTooltipPosition(
      {
        top: anchorRect.top,
        left: anchorRect.left,
        width: anchorRect.width,
        height: anchorRect.height,
        bottom: anchorRect.bottom,
      },
      { width: tipRect.width, height: tipRect.height },
      { width: window.innerWidth, height: window.innerHeight },
    );
    tipEl.style.setProperty("--tip-x", `${pos.x}px`);
    tipEl.style.setProperty("--tip-y", `${pos.y}px`);
    return true;
  };

  useLayoutEffect(() => {
    if (!tipState.visible || !parsed.main) return;
    reposition();
  }, [tipState.visible, tipState.text, parsed.main]);

  useEffect(() => {
    const stashedTitles = stashedTitlesRef.current;

    const clearShowTimer = () => {
      if (showTimerRef.current !== null) {
        window.clearTimeout(showTimerRef.current);
        showTimerRef.current = null;
      }
    };

    const clearCoolTimer = () => {
      if (coolTimerRef.current !== null) {
        window.clearTimeout(coolTimerRef.current);
        coolTimerRef.current = null;
      }
    };

    const disconnectObserver = () => {
      if (observerRef.current) {
        observerRef.current.disconnect();
        observerRef.current = null;
      }
    };

    const suppressNativeTitle = (el: Element): string => {
      const raw = el.getAttribute("title");
      if (raw !== null && raw.trim().length > 0) {
        stashedTitles.set(el, raw);
        el.setAttribute("title", "");
        return raw;
      }
      return stashedTitles.get(el) ?? "";
    };

    const restoreNativeTitle = (el: Element | null) => {
      if (!el) return;
      const orig = stashedTitles.get(el);
      if (orig === undefined) return;
      stashedTitles.delete(el);
      // Only restore if our empty suppression marker is still intact.
      if (el.isConnected && el.hasAttribute("title") && el.getAttribute("title") === "") {
        el.setAttribute("title", orig);
      }
    };

    const hideTooltip = (immediateCooldown: boolean) => {
      clearShowTimer();
      disconnectObserver();
      restoreNativeTitle(activeElRef.current);
      activeElRef.current = null;
      setTipState((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      clearCoolTimer();
      if (immediateCooldown) {
        isWarmRef.current = false;
      } else if (isWarmRef.current) {
        coolTimerRef.current = window.setTimeout(() => {
          isWarmRef.current = false;
          coolTimerRef.current = null;
        }, TOOLTIP_COOLDOWN_MS);
      }
    };

    const findTooltipTarget = (node: EventTarget | null): Element | null => {
      let cur = node instanceof Element ? node : null;
      while (cur) {
        const hasOptOut = cur.hasAttribute("data-native-tooltip");
        if (cur.hasAttribute("title") || stashedTitles.has(cur)) {
          if (!shouldInterceptTooltipElement(cur.tagName, hasOptOut)) {
            return null;
          }
          const stashed = stashedTitles.get(cur);
          if (stashed && stashed.trim().length > 0) {
            return cur;
          }
          const attr = cur.getAttribute("title");
          if (attr !== null) {
            // An explicit empty title="" blocks ancestor tooltips per HTML semantics.
            return attr.trim().length > 0 ? cur : null;
          }
        }
        cur = cur.parentElement;
      }
      return null;
    };

    const watchActiveTitle = (el: Element) => {
      disconnectObserver();
      const obs = new MutationObserver(() => {
        if (activeElRef.current !== el) return;
        if (!el.hasAttribute("title")) {
          // React explicitly removed the title prop while hovered.
          stashedTitles.delete(el);
          hideTooltip(false);
          return;
        }
        const next = el.getAttribute("title");
        if (next === null || next === "") return;
        if (next.trim().length === 0) {
          stashedTitles.delete(el);
          hideTooltip(false);
          return;
        }
        stashedTitles.set(el, next);
        el.setAttribute("title", "");
        if (visibleRef.current) {
          setTipState({ text: next, visible: true });
        }
      });
      obs.observe(el, { attributes: true, attributeFilter: ["title"] });
      observerRef.current = obs;
    };

    const revealTarget = (el: Element) => {
      if (activeElRef.current !== el || !el.isConnected) return;
      const text = suppressNativeTitle(el);
      if (!text.trim()) {
        hideTooltip(false);
        return;
      }
      clearCoolTimer();
      isWarmRef.current = true;
      setTipState({ text, visible: true });
    };

    const activateTarget = (target: Element, instant: boolean) => {
      if (target === activeElRef.current) return;
      clearShowTimer();
      disconnectObserver();
      restoreNativeTitle(activeElRef.current);

      activeElRef.current = target;
      const text = suppressNativeTitle(target);
      if (!text.trim()) {
        activeElRef.current = null;
        return;
      }
      watchActiveTitle(target);

      const delay = instant
        ? 0
        : isWarmRef.current
          ? TOOLTIP_WARM_DELAY_MS
          : TOOLTIP_SHOW_DELAY_MS;

      if (delay === 0) {
        revealTarget(target);
      } else {
        showTimerRef.current = window.setTimeout(() => {
          showTimerRef.current = null;
          revealTarget(target);
        }, delay);
      }
    };

    const onPointerOver = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const target = findTooltipTarget(e.target);
      if (!target) {
        if (activeElRef.current) hideTooltip(false);
        return;
      }
      activateTarget(target, false);
    };

    const onPointerOut = (e: PointerEvent) => {
      if (!activeElRef.current) return;
      const next = findTooltipTarget(e.relatedTarget);
      if (next === activeElRef.current) return;
      if (!next) {
        hideTooltip(false);
      }
    };

    const onFocusIn = (e: FocusEvent) => {
      const target = findTooltipTarget(e.target);
      if (!target) return;
      // Only show tooltip on keyboard focus-visible, not regular mouse clicks.
      try {
        if (!target.matches(":focus-visible")) return;
      } catch {
        return;
      }
      activateTarget(target, true);
    };

    const onFocusOut = () => {
      if (activeElRef.current) hideTooltip(true);
    };

    const dismissVisibleOnly = () => {
      clearShowTimer();
      clearCoolTimer();
      isWarmRef.current = false;
      setTipState((prev) => (prev.visible ? { ...prev, visible: false } : prev));
    };

    const onPointerDown = () => {
      // Keep native title suppressed while the pointer remains over the clicked
      // element so the browser won't pop a native tooltip after clicking.
      if (activeElRef.current || visibleRef.current) dismissVisibleOnly();
    };

    const onScroll = () => {
      if (activeElRef.current || visibleRef.current) hideTooltip(true);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && (activeElRef.current || visibleRef.current)) {
        hideTooltip(true);
      }
    };

    const onBlurOrResize = () => {
      if (activeElRef.current || visibleRef.current) hideTooltip(true);
    };

    document.addEventListener("pointerover", onPointerOver, true);
    document.addEventListener("pointerout", onPointerOut, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onBlurOrResize);
    window.addEventListener("blur", onBlurOrResize);

    return () => {
      clearShowTimer();
      clearCoolTimer();
      disconnectObserver();
      restoreNativeTitle(activeElRef.current);
      activeElRef.current = null;
      document.removeEventListener("pointerover", onPointerOver, true);
      document.removeEventListener("pointerout", onPointerOut, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("focusout", onFocusOut, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onBlurOrResize);
      window.removeEventListener("blur", onBlurOrResize);
    };
  }, []);

  // Guard while visible: hide immediately if anchor unmounts or becomes hidden (e.g. archiving a row).
  useEffect(() => {
    if (!tipState.visible) return;
    let rafId = 0;
    const tick = () => {
      const ok = reposition();
      if (!ok) {
        const el = activeElRef.current;
        if (el) {
          const orig = stashedTitlesRef.current.get(el);
          if (orig !== undefined) {
            stashedTitlesRef.current.delete(el);
            if (el.isConnected && el.hasAttribute("title") && el.getAttribute("title") === "") {
              el.setAttribute("title", orig);
            }
          }
        }
        activeElRef.current = null;
        isWarmRef.current = false;
        setTipState((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [tipState.visible]);

  const show = tipState.visible && parsed.main.length > 0;

  return createPortal(
    <div
      ref={tipRef}
      role="tooltip"
      aria-hidden={!show}
      className={show ? "clowder-tooltip clowder-tooltip-visible" : "clowder-tooltip"}
    >
      <div className="clowder-tooltip-box">
        {parsed.kbd ? (
          <div className="clowder-tooltip-head">
            <span className="clowder-tooltip-main">{parsed.main}</span>
            <kbd className="clowder-tooltip-kbd">{renderTooltipKbd(parsed.kbd)}</kbd>
          </div>
        ) : (
          <div className="clowder-tooltip-main">{parsed.main}</div>
        )}
        {parsed.sub && <div className="clowder-tooltip-sub">{parsed.sub}</div>}
      </div>
    </div>,
    document.body,
  );
}
