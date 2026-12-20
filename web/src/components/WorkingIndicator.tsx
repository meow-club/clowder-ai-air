import { useEffect, useLayoutEffect, type ReactNode, useRef, type CSSProperties } from "react";
import { isWindowsDesktopChrome } from "../lib/desktopBridge";
import { RefreshCw } from "lucide-react";
import { dotsPainter, progressPainter, subscribeWorkingTicker } from "../lib/workingTicker";

export interface WorkingIndicatorProps {
  /** Pixel diameter of the ring (default 13, aligned with 13.5px sidebar titles). */
  size?: number;
  tone?: "accent" | "inherit";
  className?: string;
  style?: CSSProperties;
  title?: string;
  "aria-label"?: string;
}

/** Windows desktop steps a six-dot orbit. Other clients rotate a fixed arc. */
export function WorkingIndicator({
  size = 13,
  tone = "accent",
  className,
  style,
  title,
  "aria-label": ariaLabel,
}: WorkingIndicatorProps) {
  const windows = isWindowsDesktopChrome();
  const svg = useRef<SVGSVGElement | null>(null);
  useEffect(() => {
    if (windows && svg.current) return subscribeWorkingTicker(svg.current);
  }, [windows]);

  const cls = ["working-ring", tone === "inherit" && "is-inherit", className].filter(Boolean).join(" ");
  const isAnnounced = Boolean(ariaLabel);
  return (
    <span
      className={cls}
      style={{ width: size, height: size, ...style }}
      title={title}
      role={isAnnounced ? "status" : undefined}
      aria-label={ariaLabel}
      aria-hidden={isAnnounced ? undefined : true}
    >
      <svg
        ref={svg}
        className="working-ring-svg"
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        {windows ? (
          <g fill="currentColor">
            <circle cx="8" cy="2.85" r="1.85" opacity="1" />
            <circle cx="3.54" cy="5.42" r="1.65" opacity="0.82" />
            <circle cx="3.54" cy="10.58" r="1.48" opacity="0.62" />
            <circle cx="8" cy="13.15" r="1.32" opacity="0.44" />
            <circle cx="12.46" cy="10.58" r="1.22" opacity="0.3" />
            <circle cx="12.46" cy="5.42" r="1.15" opacity="0.2" />
          </g>
        ) : (
          <>
            <circle
              className="working-ring-track"
              cx="8"
              cy="8"
              r="5.4"
              strokeWidth="1.75"
            />
            <circle
              className="working-ring-arc"
              cx="8"
              cy="8"
              r="5.4"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeDasharray="11.5 34"
            />
          </>
        )}
      </svg>
    </span>
  );
}

export function RefreshSpinner({ active, strokeWidth, ...props }: WorkingIndicatorProps & {
  active: boolean;
  strokeWidth?: number;
}) {
  return active ? <WorkingIndicator {...props} tone="inherit" /> : <RefreshCw aria-hidden="true" {...props} strokeWidth={strokeWidth} />;
}

export function WaitingDots({ label, children }: { label?: string; children?: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el && isWindowsDesktopChrome()) {
      return subscribeWorkingTicker(el, dotsPainter(el.children));
    }
  }, []);
  return (
    <span ref={ref} className={label ? "msg-wait-dots" : "working-routing-dots"}
      role={label ? "status" : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <i /><i /><i />
      {children}
    </span>
  );
}

export function ProgressFill({ pct }: { pct: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const unknown = pct === 0;
  useLayoutEffect(() => {
    const el = ref.current;
    if (unknown && el && isWindowsDesktopChrome()) return subscribeWorkingTicker(el, progressPainter(el));
  }, [unknown]);
  return <div ref={ref} className={unknown ? "cli-progress-fill is-indeterminate" : "cli-progress-fill"}
    style={pct > 0 ? { width: pct + "%" } : undefined} />;
}
