import type { CSSProperties } from "react";

export interface WorkingIndicatorProps {
  /** Pixel diameter of the ring (default 13, aligned with 13.5px sidebar titles). */
  size?: number;
  className?: string;
  style?: CSSProperties;
  title?: string;
  "aria-label"?: string;
}

/**
 * Shared fine-track rotating arc indicator for active/running states.
 * Inherits the active theme accent via `var(--blue)` (Minimal blue / Cat Cafe warm cinnamon,
 * light & dark). Animates only compositor `transform: rotate` on a fixed-length SVG arc
 * (zero `stroke-dasharray` layout/style recalculation).
 */
export function WorkingIndicator({
  size = 13,
  className,
  style,
  title,
  "aria-label": ariaLabel,
}: WorkingIndicatorProps) {
  const cls = className ? `working-ring ${className}` : "working-ring";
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
        className="working-ring-svg"
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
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
      </svg>
    </span>
  );
}
