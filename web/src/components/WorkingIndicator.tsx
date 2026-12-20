import type { CSSProperties } from "react";

export interface WorkingIndicatorProps {
  /** Pixel diameter of the indicator (default 13, aligned with 13.5px sidebar titles). */
  size?: number;
  className?: string;
  style?: CSSProperties;
  title?: string;
  "aria-label"?: string;
}

/** Smooth theme-colored kneading cat paw indicator shared across all platforms. */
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
        className="working-paw-pad"
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="currentColor"
        aria-hidden="true"
      >
        <path d="M4.5 10.8 C4.5 9.0 6.0 7.7 8.0 7.7 C10.0 7.7 11.5 9.0 11.5 10.8 C11.5 12.4 10.2 13.3 8.8 13.1 C8.3 13.0 7.7 13.0 7.2 13.1 C5.8 13.3 4.5 12.4 4.5 10.8 Z" />
      </svg>
      <span className="working-paw-toe is-toe-0" aria-hidden="true" />
      <span className="working-paw-toe is-toe-1" aria-hidden="true" />
      <span className="working-paw-toe is-toe-2" aria-hidden="true" />
    </span>
  );
}
