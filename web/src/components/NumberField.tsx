import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../lib/i18n";
import {
  clampNumber,
  computePopoverPosition,
  formatNumberTrigger,
  parseIntegerDraft,
  sanitizeDecimalInput,
  stepDecimalDraft,
  stepIntegerValue,
  type NumberFieldPreset,
  type NumberFieldSentinel,
  type NumberFieldSlider,
} from "../lib/numberField";
import "./NumberField.css";

const POPOVER_WIDTH = 224;
const POPOVER_EST_HEIGHT = 176;

export interface PresetNumberFieldProps {
  value: number;
  onChange: (next: number) => void;
  /** Fired when user finishes choosing (preset click, slider release, custom Enter/blur). */
  onCommit?: (next: number) => void;
  presets: NumberFieldPreset[];
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  sentinel?: NumberFieldSentinel;
  slider?: NumberFieldSlider;
  popTitle?: string;
  rangeHint?: string;
  customPlaceholder?: string;
  variant?: "card" | "recessed" | "inset";
  size?: "md" | "sm";
  disabled?: boolean;
  ariaLabel?: string;
  title?: string;
}

export interface PlainNumberFieldProps {
  presets?: undefined;
  id?: string;
  value: string;
  onChange: (next: string) => void;
  onCommit?: (next: string) => void;
  min?: number;
  max?: number;
  step?: number;
  decimals?: number;
  prefix?: string;
  unit?: string;
  placeholder?: string;
  fullWidth?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  title?: string;
}

export type NumberFieldProps = PresetNumberFieldProps | PlainNumberFieldProps;

function PresetNumberField({
  value,
  onChange,
  onCommit,
  presets,
  min,
  max,
  step = 1,
  unit,
  sentinel,
  slider,
  popTitle,
  rangeHint,
  customPlaceholder,
  variant = "card",
  size = "md",
  disabled = false,
  ariaLabel,
  title,
}: PresetNumberFieldProps) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const [customDraft, setCustomDraft] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const sliderDirtyRef = useRef(false);
  const latestSliderRef = useRef(value);
  const escCancelRef = useRef(false);
  const customDirtyRef = useRef(false);
  const customDraftRef = useRef("");

  const isSentinel = Boolean(sentinel && value === sentinel.value);

  const syncPosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const popH = popRef.current?.offsetHeight || POPOVER_EST_HEIGHT;
    const next = computePopoverPosition(rect, POPOVER_WIDTH, popH, {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    setPos({ top: next.top, left: next.left });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    syncPosition();
  }, [open, syncPosition]);

  const commitDraftValue = useCallback(
    (raw: string) => {
      const parsed = parseIntegerDraft(raw, { min, max, sentinel });
      if (parsed.ok && parsed.value !== value) {
        onChange(parsed.value);
        onCommit?.(parsed.value);
      }
      return parsed;
    },
    [max, min, onChange, onCommit, sentinel, value],
  );

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || popRef.current?.contains(target)) {
        return;
      }
      if (customDirtyRef.current) {
        customDirtyRef.current = false;
        commitDraftValue(customDraftRef.current);
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        escCancelRef.current = true;
        customDirtyRef.current = false;
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onReposition = () => syncPosition();
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  }, [open, syncPosition, commitDraftValue]);

  const openPopover = () => {
    if (disabled) return;
    if (open) {
      setOpen(false);
      return;
    }
    escCancelRef.current = false;
    sliderDirtyRef.current = false;
    customDirtyRef.current = false;
    latestSliderRef.current = value;
    const initDraft = isSentinel ? "" : String(value);
    customDraftRef.current = initDraft;
    setCustomDraft(initDraft);
    setOpen(true);
  };

  const commitCustomDraft = (closeAfter: boolean) => {
    if (escCancelRef.current) {
      escCancelRef.current = false;
      return;
    }
    customDirtyRef.current = false;
    const parsed = commitDraftValue(customDraft);
    if (parsed.ok) {
      const nextStr =
        sentinel && parsed.value === sentinel.value ? "" : String(parsed.value);
      customDraftRef.current = nextStr;
      setCustomDraft(nextStr);
    } else {
      const resetStr = isSentinel ? "" : String(value);
      customDraftRef.current = resetStr;
      setCustomDraft(resetStr);
    }
    if (closeAfter) {
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  const flushSliderCommit = () => {
    if (!sliderDirtyRef.current) return;
    sliderDirtyRef.current = false;
    onCommit?.(latestSliderRef.current);
  };

  const triggerDisplay = formatNumberTrigger(value, { sentinel, unit });
  const triggerCls = [
    "nf-trigger",
    size === "sm" ? "is-sm" : "",
    variant === "recessed" ? "is-recessed" : "",
    variant === "inset" ? "is-inset" : "",
    open ? "is-open" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const sliderVal = slider
    ? isSentinel
      ? slider.min
      : clampNumber(value, slider.min, slider.max)
    : value;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={triggerCls}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={ariaLabel}
        title={title}
        onClick={openPopover}
      >
        <span>{triggerDisplay.text}</span>
        {triggerDisplay.showUnit && <span className="nf-unit">{unit}</span>}
        <span className="nf-caret" aria-hidden="true">
          <ChevronDown size={12} />
        </span>
      </button>

      {open &&
        createPortal(
          <div
            ref={popRef}
            className="nf-pop"
            role="dialog"
            aria-label={popTitle || ariaLabel || L("数值选择", "Choose value")}
            style={{ top: pos.top, left: pos.left }}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            {(popTitle || rangeHint) && (
              <div className="nf-pop-head">
                <span>{popTitle || ""}</span>
                <span>{rangeHint || ""}</span>
              </div>
            )}

            <div className="nf-presets">
              {presets.map((p) => (
                <button
                  key={p.value}
                  type="button"
                  className={`nf-preset${value === p.value ? " is-active" : ""}`}
                  onClick={() => {
                    onChange(p.value);
                    onCommit?.(p.value);
                    setOpen(false);
                    triggerRef.current?.focus();
                  }}
                >
                  <span>{p.label}</span>
                  {p.sub && <span className="nf-preset-sub">{p.sub}</span>}
                </button>
              ))}
            </div>

            {slider && (
              <input
                type="range"
                className="nf-range"
                min={slider.min}
                max={slider.max}
                step={slider.step ?? step}
                value={sliderVal}
                aria-label={popTitle || ariaLabel || L("滑杆调节", "Adjust slider")}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  sliderDirtyRef.current = true;
                  latestSliderRef.current = next;
                  setCustomDraft(String(next));
                  onChange(next);
                }}
                onPointerUp={flushSliderCommit}
                onKeyUp={flushSliderCommit}
                onBlur={flushSliderCommit}
              />
            )}

            <div className="nf-custom-row">
              <span className="nf-custom-label">{L("自定义", "Custom")}</span>
              <div className="nf-custom-box">
                <input
                  type="text"
                  inputMode="numeric"
                  className="nf-custom-input"
                  value={customDraft}
                  placeholder={customPlaceholder ?? (isSentinel ? L("输入数值", "Enter value") : String(value))}
                  aria-label={ariaLabel ? L(`${ariaLabel}自定义`, `Custom ${ariaLabel}`) : L("自定义数值", "Custom value")}
                  onChange={(e) => {
                    customDirtyRef.current = true;
                    customDraftRef.current = e.target.value;
                    setCustomDraft(e.target.value);
                  }}
                  onBlur={() => commitCustomDraft(false)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitCustomDraft(true);
                    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                      e.preventDefault();
                      const mult = e.shiftKey ? 5 : 1;
                      const dir = e.key === "ArrowUp" ? 1 : -1;
                      const parsed = parseIntegerDraft(customDraft, { min, max, sentinel });
                      const base = parsed.ok ? parsed.value : value;
                      const next = stepIntegerValue(base, dir * step * mult, {
                        min,
                        max,
                        sentinel,
                      });
                      setCustomDraft(
                        sentinel && next === sentinel.value ? "" : String(next),
                      );
                      onChange(next);
                      onCommit?.(next);
                    }
                  }}
                />
                {unit && <span className="nf-unit">{unit}</span>}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

function PlainNumberField({
  id,
  value,
  onChange,
  onCommit,
  min = 0,
  max,
  step = 0.01,
  decimals = 2,
  prefix,
  unit,
  placeholder,
  fullWidth = false,
  disabled = false,
  ariaLabel,
  title,
}: PlainNumberFieldProps) {
  return (
    <div className={`nf-plain${fullWidth ? " is-full" : ""}`} title={title}>
      {prefix && <span className="nf-prefix">{prefix}</span>}
      <input
        id={id}
        type="text"
        inputMode="decimal"
        className="nf-plain-input"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={(e) => onChange(sanitizeDecimalInput(e.target.value))}
        onBlur={() => onCommit?.(value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.currentTarget.blur();
          } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            const mult = e.shiftKey ? 5 : 1;
            const dir = e.key === "ArrowUp" ? 1 : -1;
            const next = stepDecimalDraft(value, dir * step * mult, {
              min,
              max,
              decimals,
            });
            onChange(next);
          }
        }}
      />
      {unit && <span className="nf-unit">{unit}</span>}
    </div>
  );
}

export function NumberField(props: NumberFieldProps) {
  if (props.presets && props.presets.length > 0) {
    return <PresetNumberField {...props} />;
  }
  return <PlainNumberField {...(props as PlainNumberFieldProps)} />;
}
