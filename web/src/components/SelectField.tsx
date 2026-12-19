import { Check, ChevronDown, Search, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../lib/i18n";
import {
  computeSelectPopoverPosition,
  filterSelectOptions,
  findInitialHighlightIndex,
  resolveSelectedOption,
  shouldShowSelectSearch,
  stepEnabledOptionIndex,
  type SelectOption,
} from "../lib/selectField";
import "./SelectField.css";

export type { SelectOption };

export interface SelectFieldProps<T extends string = string> {
  id?: string;
  value: T;
  onChange: (next: T) => void;
  options: readonly SelectOption<T>[];
  /**
   * Visual variant matched to host context:
   * - "filter": compact 26px toolbar capsule (lights up + 1-click clear when !== defaultValue)
   * - "inset": quiet 28px right-aligned trigger for Apple inset-row (pixel-aligned with NumberField inset)
   * - "field": 32px recessed form field for dialogs & cards
   * - "action": lightweight action trigger (e.g. "+ 工作区项目…") that fires onChange without active selection
   */
  variant?: "filter" | "inset" | "field" | "action";
  /** Default/unfiltered value; enables active tint + 1-click clear button for "filter" and muted styling for "inset". */
  defaultValue?: T;
  /** Shown when no option matches value (or always for "action" variant). */
  placeholder?: string;
  /** Popover horizontal alignment relative to trigger. Defaults to "right" for inset, "left" otherwise. */
  align?: "left" | "right";
  /** Force search bar on/off. Defaults to automatic when options.length >= 7. */
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyText?: string;
  fullWidth?: boolean;
  maxWidth?: number;
  disabled?: boolean;
  ariaLabel?: string;
  title?: string;
  className?: string;
}

const POP_MIN_WIDTH = 152;
const POP_MAX_WIDTH = 320;
const POP_EST_HEIGHT = 220;

export function SelectField<T extends string = string>({
  id,
  value,
  onChange,
  options,
  variant = "filter",
  defaultValue,
  placeholder,
  align,
  searchable,
  searchPlaceholder,
  emptyText,
  fullWidth = false,
  maxWidth,
  disabled = false,
  ariaLabel,
  title,
  className,
}: SelectFieldProps<T>) {
  const { L } = useI18n();
  const resolvedSearchPlaceholder = searchPlaceholder ?? L("筛选选项…", "Filter options…");
  const resolvedEmptyText = emptyText ?? L("没有匹配项", "No matching options");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [kbIndex, setKbIndex] = useState(-1);
  const [popPos, setPopPos] = useState<{ top: number; left: number; minWidth: number }>({
    top: 0,
    left: 0,
    minWidth: POP_MIN_WIDTH,
  });

  const listboxId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const resolvedAlign = align ?? (variant === "inset" ? "right" : "left");
  const showSearch = shouldShowSelectSearch(options.length, searchable);
  const selectedOption = useMemo(
    () => (variant === "action" ? undefined : resolveSelectedOption(options, value)),
    [options, value, variant],
  );
  const filteredOptions = useMemo(
    () => (showSearch ? filterSelectOptions(options, query) : options.slice()),
    [options, query, showSearch],
  );

  const isFiltered =
    variant === "filter" && defaultValue !== undefined && value !== defaultValue;
  const isDefaultInset =
    variant === "inset" &&
    ((defaultValue !== undefined && value === defaultValue) || !selectedOption);

  const syncPosition = useCallback(() => {
    const triggerEl = triggerRef.current;
    if (!triggerEl) return;
    const rect = triggerEl.getBoundingClientRect();
    const desiredMin = Math.min(Math.max(rect.width, POP_MIN_WIDTH), POP_MAX_WIDTH);
    const popEl = popRef.current;
    const popW = popEl ? Math.max(popEl.offsetWidth, desiredMin) : desiredMin;
    const popH = popEl ? popEl.offsetHeight : POP_EST_HEIGHT;
    const next = computeSelectPopoverPosition(
      rect,
      popW,
      popH,
      { width: window.innerWidth, height: window.innerHeight },
      resolvedAlign,
    );
    setPopPos({ top: next.top, left: next.left, minWidth: desiredMin });
  }, [resolvedAlign]);

  useLayoutEffect(() => {
    if (!open) return;
    syncPosition();
  }, [open, filteredOptions.length, syncPosition]);

  useEffect(() => {
    if (!open || !showSearch) return;
    const frame = requestAnimationFrame(() => {
      searchRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, showSearch]);

  const closeAndFocus = useCallback((returnFocus: boolean) => {
    setOpen(false);
    setQuery("");
    if (returnFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  const selectOption = useCallback(
    (opt: SelectOption<T>) => {
      if (opt.disabled) return;
      if (variant === "action" || opt.value !== value) {
        onChange(opt.value);
      }
      closeAndFocus(true);
    },
    [closeAndFocus, onChange, value, variant],
  );

  // Keep kbIndex valid when filtered options change.
  useEffect(() => {
    if (!open) return;
    setKbIndex((prev) => {
      if (prev >= 0 && prev < filteredOptions.length && !filteredOptions[prev].disabled) {
        return prev;
      }
      return findInitialHighlightIndex(filteredOptions, value);
    });
  }, [open, filteredOptions, value]);

  // Scroll highlighted option into view on keyboard move.
  useEffect(() => {
    if (!open || kbIndex < 0) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-opt-idx="${kbIndex}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [open, kbIndex]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || popRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
      setQuery("");
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeAndFocus(true);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setKbIndex((prev) => stepEnabledOptionIndex(filteredOptions, prev, 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setKbIndex((prev) => stepEnabledOptionIndex(filteredOptions, prev, -1));
      } else if (e.key === "Home") {
        if (document.activeElement !== searchRef.current) {
          e.preventDefault();
          const first = filteredOptions.findIndex((o) => !o.disabled);
          if (first >= 0) setKbIndex(first);
        }
      } else if (e.key === "End") {
        if (document.activeElement !== searchRef.current) {
          e.preventDefault();
          for (let i = filteredOptions.length - 1; i >= 0; i -= 1) {
            if (!filteredOptions[i].disabled) {
              setKbIndex(i);
              break;
            }
          }
        }
      } else if (e.key === "Enter") {
        const active = kbIndex >= 0 ? filteredOptions[kbIndex] : undefined;
        if (active && !active.disabled) {
          e.preventDefault();
          e.stopPropagation();
          selectOption(active);
        }
      }
    };
    const onScroll = (e: Event) => {
      if (popRef.current && e.target instanceof Node && popRef.current.contains(e.target)) {
        return;
      }
      syncPosition();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", syncPosition);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", syncPosition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, filteredOptions, kbIndex, closeAndFocus, selectOption, syncPosition]);

  const toggleOpen = () => {
    if (disabled) return;
    if (open) {
      closeAndFocus(false);
      return;
    }
    setQuery("");
    setKbIndex(findInitialHighlightIndex(options, value));
    setOpen(true);
  };

  const handleTriggerKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled || open) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setQuery("");
      setKbIndex(findInitialHighlightIndex(options, value));
      setOpen(true);
    }
  };

  const handleClear = (e: ReactMouseEvent<HTMLSpanElement>) => {
    e.stopPropagation();
    e.preventDefault();
    if (disabled || defaultValue === undefined) return;
    setOpen(false);
    setQuery("");
    onChange(defaultValue);
  };

  const displayLabel =
    variant === "action"
      ? placeholder || L("选择…", "Select…")
      : selectedOption?.label ?? placeholder ?? String(value);

  const variantCls =
    variant === "filter"
      ? "is-filter"
      : variant === "inset"
        ? "is-inset"
        : variant === "field"
          ? "is-field"
          : "is-action";

  const triggerCls = [
    "sf-trigger",
    variantCls,
    open ? "is-open" : "",
    isFiltered ? "is-filtered" : "",
    isDefaultInset ? "is-muted" : "",
    fullWidth || variant === "field" ? "is-full" : "",
    className || "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        className={triggerCls}
        style={maxWidth ? { maxWidth } : undefined}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        title={title ?? displayLabel}
        onClick={toggleOpen}
        onKeyDown={handleTriggerKeyDown}
      >
        {isFiltered && <span className="sf-active-dot" aria-hidden="true" />}
        <span className="sf-trigger-main">
          <span className="sf-trigger-label">{displayLabel}</span>
          {variant === "field" && selectedOption?.sub && (
            <span className="sf-trigger-sub">{selectedOption.sub}</span>
          )}
        </span>
        {isFiltered ? (
          <span
            className="sf-clear-btn"
            role="button"
            tabIndex={-1}
            aria-label={L("清除筛选", "Clear filter")}
            title={L("清除筛选", "Clear filter")}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={handleClear}
          >
            <X size={11} />
          </span>
        ) : (
          <span className="sf-caret" aria-hidden="true">
            <ChevronDown size={12} />
          </span>
        )}
      </button>

      {open &&
        createPortal(
          <div
            ref={popRef}
            id={listboxId}
            className="sf-pop"
            role="listbox"
            aria-label={ariaLabel || L("选择项", "Options")}
            style={{
              top: popPos.top,
              left: popPos.left,
              minWidth: popPos.minWidth,
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            {showSearch && (
              <div className="sf-search">
                <Search size={12} className="sf-search-ic" aria-hidden="true" />
                <input
                  ref={searchRef}
                  type="text"
                  className="sf-search-input"
                  value={query}
                  placeholder={resolvedSearchPlaceholder}
                  aria-label={resolvedSearchPlaceholder}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setKbIndex(0);
                  }}
                />
                {query ? (
                  <button
                    type="button"
                    className="sf-search-clear"
                    aria-label={L("清空搜索", "Clear search")}
                    onClick={() => {
                      setQuery("");
                      searchRef.current?.focus();
                    }}
                  >
                    <X size={11} />
                  </button>
                ) : (
                  <span className="sf-kbd" aria-hidden="true">
                    ↑↓
                  </span>
                )}
              </div>
            )}

            <div ref={listRef} className="sf-list">
              {filteredOptions.length === 0 ? (
                <div className="sf-empty">{resolvedEmptyText}</div>
              ) : (
                filteredOptions.map((opt, idx) => {
                  const isSelected = variant !== "action" && opt.value === value;
                  const isKb = idx === kbIndex;
                  return (
                    <button
                      key={`${opt.value}-${idx}`}
                      type="button"
                      role="option"
                      data-opt-idx={idx}
                      aria-selected={isSelected}
                      disabled={opt.disabled}
                      className={`sf-opt${isSelected ? " is-selected" : ""}${isKb ? " is-kb" : ""}`}
                      onMouseEnter={() => {
                        if (!opt.disabled) setKbIndex(idx);
                      }}
                      onClick={() => selectOption(opt)}
                    >
                      <span className="sf-opt-label" title={opt.label}>
                        {opt.label}
                      </span>
                      <span className="sf-opt-right">
                        {opt.count !== undefined && (
                          <span className="sf-opt-meta">{opt.count}</span>
                        )}
                        {opt.count === undefined && opt.sub && (
                          <span className="sf-opt-meta">{opt.sub}</span>
                        )}
                        {variant !== "action" && (
                          <span className="sf-opt-check" aria-hidden="true">
                            {isSelected && <Check size={13} />}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
