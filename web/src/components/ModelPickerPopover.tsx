import { RefreshSpinner } from "./WorkingIndicator";
import {
  Check,
  ChevronDown,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { Agent, DetectedHarness, ModelOption } from "../lib/api";
import { supportsFast } from "../lib/memberDraft";
import { isImeComposing } from "../lib/ime";
import { buildDefaultModelTooltip } from "../lib/modelPickerTooltip";
import { EFFORT_SHORT, formatEffortShort, resolveEffortTier } from "../lib/topicEffort";
import { tr, useI18n } from "../lib/i18n";
import { HarnessGlyph, getHarnessInfo } from "./AgentAvatar";
import "./ModelPickerPopover.css";

export { formatEffortShort };

const GROUP_PREFIX_MAP: Record<string, string> = {
  auto: "Routing Group",
  codex: "ChatGPT",
  devin: "Devin",
  grok: "Grok",
  deepseek: "DeepSeek",
  "opencode-go": "OpenCode Go",
  anthropic: "Anthropic",
  google: "Google",
};

const TRAILING_GROUP_SUFFIX_RE =
  /\s*·\s*(routing group|ChatGPT|Devin|Grok|DeepSeek|OpenCode Go)$/i;

const MODEL_SEARCH_RENDER_LIMIT = 120;
const COLLAPSED_GROUP_LIMIT = 4;

export function resolveHarnessModelOptions(
  harness: DetectedHarness | undefined,
  adapter: string,
): ModelOption[] {
  if (harness?.modelOptions && harness.modelOptions.length > 0) {
    return harness.modelOptions;
  }
  const fallbackIds = harness?.models ?? getHarnessInfo(adapter).models;
  const fallbackEfforts = harness?.defaultEffortLevels;
  return fallbackIds.map((id) => ({
    id,
    label: id,
    effortLevels: fallbackEfforts,
  }));
}

interface NormalizedModelOption extends ModelOption {
  cleanName: string;
  subText: string;
  resolvedGroup: string;
}

interface ModelGroup {
  name: string;
  items: NormalizedModelOption[];
}

function normalizeModelOption(adapter: string, opt: ModelOption): NormalizedModelOption {
  let group = (opt.group ?? "").trim();
  let cleanName = (opt.label || opt.id).trim();
  let subText = opt.id;

  if (adapter === "claude") {
    if (!opt.id.includes("/")) {
      group = tr("快捷槽位", "Quick Aliases");
      const cap = opt.id.charAt(0).toUpperCase() + opt.id.slice(1);
      if (cleanName.toLowerCase() !== opt.id.toLowerCase() && cleanName !== cap) {
        subText = cleanName;
        cleanName = cap;
      } else {
        cleanName = cap;
        subText = opt.id;
      }
    } else {
      const prefix = opt.id.split("/")[0];
      group = GROUP_PREFIX_MAP[prefix] ?? prefix.toUpperCase();
      cleanName = cleanName.replace(TRAILING_GROUP_SUFFIX_RE, "");
    }
  } else if (adapter === "codex") {
    if (!opt.id.includes("/")) {
      group = "OpenAI · Codex";
    } else {
      const prefix = opt.id.split("/")[0];
      group = GROUP_PREFIX_MAP[prefix] ?? prefix;
      cleanName = cleanName.replace(TRAILING_GROUP_SUFFIX_RE, "");
    }
  } else if (adapter === "antigravity") {
    if (opt.id.startsWith("gemini-4")) group = "Gemini 4";
    else if (opt.id.includes("orchestrator")) group = "Orchestrator";
    else if (opt.id.startsWith("claude")) group = "Claude 5.5";
    else group = tr("其他", "Other");
  } else if (!group) {
    group = tr("可用模型", "Available Models");
  }

  return {
    ...opt,
    cleanName,
    subText,
    resolvedGroup: group || tr("可用模型", "Available Models"),
  };
}

export function getDisplayModelTitle(
  adapter: string,
  model: string,
  options: ModelOption[],
): string {
  const m = model.trim();
  if (!m) return tr("CLI 默认", "CLI Default");
  const opt = options.find((x) => x.id === m);
  if (!opt) return m;
  return normalizeModelOption(adapter, opt).cleanName;
}

interface ModelPickerPopoverProps {
  adapter: string;
  harness?: DetectedHarness;
  options: ModelOption[];
  model: string;
  reasoningEffort: string;
  serviceTier?: Agent["codexServiceTier"];
  fastSupported?: boolean;
  onSelectTier: (tier: NonNullable<Agent["codexServiceTier"]>) => void;
  scanning: boolean;
  hasReadinessBanner: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  onSelectModel: (model: string, nextEffort: string, shouldClose: boolean) => void;
  onSelectEffort: (effort: string) => void;
  onRefresh: () => void;
  onClose: () => void;
}

export function ModelPickerPopover({
  adapter,
  harness,
  options,
  model,
  reasoningEffort,
  serviceTier = "",
  fastSupported,
  onSelectTier,
  scanning,
  hasReadinessBanner,
  anchorRef,
  onSelectModel,
  onSelectEffort,
  onRefresh,
  onClose,
}: ModelPickerPopoverProps) {
  const { L, resolvedLocale } = useI18n();
  const popRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const isCustomInitial = Boolean(model && !options.some((o) => o.id === model));
  const [showCustomInput, setShowCustomInput] = useState(isCustomInitial);
  const [customDraft, setCustomDraft] = useState(model);
  const [posStyle, setPosStyle] = useState<CSSProperties>({
    position: "fixed",
    visibility: "hidden",
  });

  useEffect(() => {
    setCustomDraft(model);
  }, [model]);

  // Fixed-viewport positioning so the popover is never clipped by modal scroll containers.
  const updatePosition = () => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const popWidth = Math.min(352, window.innerWidth - 24);
    const popHeight = popRef.current?.offsetHeight || 356;

    let left = rect.right - popWidth + 6;
    if (left < 12) left = 12;
    if (left + popWidth > window.innerWidth - 12) {
      left = window.innerWidth - popWidth - 12;
    }

    let top = rect.bottom + 6;
    const maxTop = window.innerHeight - popHeight - 14;
    if (top > maxTop) {
      top = Math.max(14, maxTop);
    }

    setPosStyle({
      position: "fixed",
      top,
      left,
      width: popWidth,
      visibility: "visible",
    });
  };

  useLayoutEffect(() => {
    updatePosition();
    const onWinChange = () => updatePosition();
    window.addEventListener("resize", onWinChange);
    window.addEventListener("scroll", onWinChange, true);
    return () => {
      window.removeEventListener("resize", onWinChange);
      window.removeEventListener("scroll", onWinChange, true);
    };
  }, [showCustomInput, model, options.length, hasReadinessBanner, serviceTier, fastSupported]);

  const alternative = fastSupported === false ? options.find(supportsFast) : undefined;
  const normalized = useMemo(
    () => options.map((o) => normalizeModelOption(adapter, o)),
    [adapter, options, resolvedLocale],
  );

  const selectedOpt = useMemo(
    () => (model ? normalized.find((o) => o.id === model) ?? null : null),
    [model, normalized],
  );

  const availableEfforts = useMemo(() => {
    if (selectedOpt) return selectedOpt.effortLevels ?? [];
    return harness?.defaultEffortLevels ?? [];
  }, [selectedOpt, harness]);

  const defaultEffortHint = useMemo(() => {
    if (selectedOpt?.defaultEffort) return selectedOpt.defaultEffort;
    return harness?.defaultEffort ?? "";
  }, [selectedOpt, harness]);

  const defaultModelHint = harness?.defaultModelLabel || harness?.defaultModel || "";
  const defaultModel = harness?.defaultModel?.trim();
  const defaultOption = options.find((opt) => defaultModel ? opt.id === defaultModel : opt.isDefault);
  const defaultModelTitle = buildDefaultModelTooltip({
    defaultModel,
    defaultModelLabel: harness?.defaultModelLabel,
    defaultDescription: defaultOption?.description,
    harnessLabel: getHarnessInfo(adapter).label,
  });

  const { groups, totalMatched, renderedCount } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const map = new Map<string, NormalizedModelOption[]>();
    const order: string[] = [];
    let matched = 0;

    for (const item of normalized) {
      if (
        q &&
        !item.id.toLowerCase().includes(q) &&
        !item.cleanName.toLowerCase().includes(q) &&
        !item.subText.toLowerCase().includes(q) &&
        !item.resolvedGroup.toLowerCase().includes(q)
      ) {
        continue;
      }
      matched++;
      let arr = map.get(item.resolvedGroup);
      if (!arr) {
        arr = [];
        map.set(item.resolvedGroup, arr);
        order.push(item.resolvedGroup);
      }
      arr.push(item);
    }

    const out: ModelGroup[] = [];
    let rendered = 0;
    for (const name of order) {
      const items = map.get(name) ?? [];
      if (rendered >= MODEL_SEARCH_RENDER_LIMIT) break;
      const remaining = MODEL_SEARCH_RENDER_LIMIT - rendered;
      const isExpanded = Boolean(q) || Boolean(expandedGroups[name]);
      const cap = isExpanded ? remaining : Math.min(COLLAPSED_GROUP_LIMIT, remaining);
      out.push({ name, items });
      rendered += Math.min(items.length, cap);
    }
    return { groups: out, totalMatched: matched, renderedCount: rendered };
  }, [normalized, query, expandedGroups]);

  const defaultGroupName = L("可用模型", "Available Models");
  const showDefaultRow =
    !query.trim() ||
    L("cli 默认 default", "cli default 默认").includes(query.trim().toLowerCase()) ||
    defaultModelHint.toLowerCase().includes(query.trim().toLowerCase());

  const currentTitle = model
    ? selectedOpt?.cleanName || model
    : L("CLI 默认", "CLI Default");

  const currentSub = !model
    ? defaultModelHint
      ? L(`CLI 默认 · ${defaultModelHint}`, `CLI Default · ${defaultModelHint}`)
      : L(`${getHarnessInfo(adapter).label} 默认模型`, `${getHarnessInfo(adapter).label} default model`)
    : selectedOpt && selectedOpt.subText && selectedOpt.subText !== currentTitle
      ? selectedOpt.subText
      : L(`${getHarnessInfo(adapter).label} 指定模型`, `${getHarnessInfo(adapter).label} custom model`);

  const applyCustomModel = () => {
    const trimmed = customDraft.trim();
    const fallbackEfforts = harness?.defaultEffortLevels ?? [];
    const nextEffort = fallbackEfforts.includes(reasoningEffort) ? reasoningEffort : "";
    onSelectModel(trimmed, nextEffort, fallbackEfforts.length === 0);
    setShowCustomInput(false);
  };

  return createPortal(
    <div
      ref={popRef}
      className="model-pop-a"
      style={posStyle}
      onClick={(e) => e.stopPropagation()}
      role="dialog"
      aria-label={L("选择模型与思考强度", "Select model and reasoning effort")}
    >
      {/* Top bar: Search + Custom ID toggle + Refresh */}
      <div className="model-pop-a-top">
        <Search size={14} className="model-pop-a-icon" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={
            options.length > 0
              ? L(`搜索 ${options.length} 个模型…`, `Search ${options.length} models…`)
              : L("搜索模型…", "Search models…")
          }
          autoFocus
        />
        <button
          type="button"
          className={`model-pop-a-tool${showCustomInput ? " is-active" : ""}`}
          title={L("手动输入自定义模型 ID", "Enter custom model ID")}
          onClick={() => setShowCustomInput((v) => !v)}
        >
          <SlidersHorizontal size={13} />
        </button>
        <button
          type="button"
          className="model-pop-a-tool"
          title={L("重新从本机 CLI 拉取模型列表", "Refresh models from local CLI")}
          onClick={onRefresh}
        >
          <RefreshSpinner active={scanning} size={13} />
        </button>
      </div>

      {showCustomInput && (
        <div className="model-pop-a-custom">
          <input
            value={customDraft}
            onChange={(e) => setCustomDraft(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                applyCustomModel();
              }
            }}
            placeholder={L("输入模型 ID，回车应用…", "Enter model ID and press Enter…")}
            autoFocus
          />
          <button
            type="button"
            className="btn primary model-pop-a-apply"
            onClick={applyCustomModel}
          >
            {L("应用", "Apply")}
          </button>
        </div>
      )}

      {/* Middle: Grouped scrollable model list with ultra-thin scrollbar */}
      <div className="model-pop-a-list thin-scroll">
        {showDefaultRow && (
          <button
            type="button"
            className={`model-pop-a-row${!model ? " is-selected" : ""}`}
            title={defaultModelTitle}
            onClick={() => {
              const nextEfforts = harness?.defaultEffortLevels ?? [];
              const nextEffort = nextEfforts.includes(reasoningEffort) ? reasoningEffort : "";
              onSelectModel("", nextEffort, nextEfforts.length === 0);
            }}
          >
            <span className="model-pop-a-row-main">
              <span className="model-pop-a-row-name">{L("CLI 默认", "CLI Default")}</span>
            </span>
            {defaultModelHint && (
              <span className="model-pop-a-row-meta">{defaultModelHint}</span>
            )}
            {!model && <Check size={14} color="var(--blue)" style={{ flexShrink: 0 }} />}
          </button>
        )}

        {scanning && options.length === 0 && (
          <div className="custom-pop-empty">{L("正在读取本机 CLI 模型…", "Loading models from local CLI…")}</div>
        )}

        {!scanning && totalMatched === 0 && !showDefaultRow && (
          <div className="custom-pop-empty" style={{ textAlign: "center", padding: "14px 8px" }}>
            {L("没有匹配的模型", "No matching models")}
          </div>
        )}

        {groups.map((g) => {
          const isExpanded = Boolean(query.trim()) || Boolean(expandedGroups[g.name]);
          const limit = isExpanded ? MODEL_SEARCH_RENDER_LIMIT : COLLAPSED_GROUP_LIMIT;
          const visibleItems = g.items.slice(0, limit);
          const hiddenCount = g.items.length - visibleItems.length;

          return (
            <div key={g.name} className="model-pop-a-group">
              {(groups.length > 1 || g.name !== defaultGroupName) && (
                <div className="model-pop-a-group-head">{g.name}</div>
              )}
              {visibleItems.map((opt) => {
                const isSelected = model === opt.id;
                const showMeta = Boolean(opt.subText && opt.subText !== opt.cleanName);
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={`model-pop-a-row${isSelected ? " is-selected" : ""}`}
                    title={opt.description ? `${opt.id} · ${opt.description}` : opt.id}
                    onClick={() => {
                      const nextEfforts = opt.effortLevels ?? [];
                      const nextEffort = nextEfforts.includes(reasoningEffort)
                        ? reasoningEffort
                        : "";
                      onSelectModel(opt.id, nextEffort, nextEfforts.length === 0);
                    }}
                  >
                    <span className="model-pop-a-row-main">
                      <span className="model-pop-a-row-name">{opt.cleanName}</span>
                      {opt.isDefault && <span className="model-pop-badge">{L("默认", "Default")}</span>}
                    </span>
                    {showMeta && (
                      <span className="model-pop-a-row-meta">{opt.subText}</span>
                    )}
                    {isSelected && (
                      <Check size={14} color="var(--blue)" style={{ flexShrink: 0 }} />
                    )}
                  </button>
                );
              })}
              {hiddenCount > 0 && !query.trim() && (
                <button
                  type="button"
                  className="model-pop-a-more"
                  onClick={() =>
                    setExpandedGroups((prev) => ({ ...prev, [g.name]: true }))
                  }
                >
                  <span>{L(`展开全部 ${g.items.length} 项`, `Show all ${g.items.length}`)}</span>
                  <ChevronDown size={12} />
                </button>
              )}
            </div>
          );
        })}

        {totalMatched > renderedCount && query.trim() !== "" && (
          <div className="custom-pop-empty">
            {L(
              `已显示前 ${renderedCount} / ${totalMatched} 项，继续输入缩小范围`,
              `Showing ${renderedCount} of ${totalMatched} — keep typing to narrow results`,
            )}
          </div>
        )}
      </div>

      {/* Bottom unified surface (024 pattern): Current Model + Thinking Effort pills */}
      <div className="model-pop-a-foot">
        <div className="model-pop-a-current">
          <span className="model-pop-a-glyph">
            <HarnessGlyph adapter={adapter} size={16} />
          </span>
          <div className="model-pop-a-current-txt">
            <div className="model-pop-a-current-name" title={currentTitle}>
              {currentTitle}
            </div>
            <div className="model-pop-a-current-sub" title={currentSub}>
              {currentSub}
            </div>
          </div>
          <button
            type="button"
            className="model-pop-a-done"
            title={L("完成", "Done")}
            onClick={onClose}
          >
            <Check size={14} color="var(--blue)" />
          </button>
        </div>

        {availableEfforts.length > 0 && (
          <div className="model-pop-a-thinking">
            <div className="model-pop-a-thinking-head">
              <span className="model-pop-a-thinking-title">{L("思考强度", "Reasoning effort")}</span>
              <button
                type="button"
                className={`model-pop-a-thinking-reset${!reasoningEffort ? " is-default" : ""}`}
                onClick={() => onSelectEffort("")}
              >
                {!reasoningEffort
                  ? defaultEffortHint
                    ? L(`已用默认 (${defaultEffortHint})`, `Default (${defaultEffortHint})`)
                    : L("已用默认", "Default")
                  : L("恢复默认", "Reset")}
              </button>
            </div>
            <div className="model-pop-a-track" role="radiogroup" aria-label={L("思考强度", "Reasoning effort")}>
              {availableEfforts.map((lv) => {
                const active = reasoningEffort === lv;
                return (
                  <button
                    key={lv}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`model-pop-a-pill${active ? " is-active" : ""}`}
                    data-effort-tier={resolveEffortTier(lv, availableEfforts) ?? undefined}
                    title={lv}
                    onClick={() => onSelectEffort(lv)}
                  >
                    {formatEffortShort(lv)}
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {adapter === "codex" && (
          <div className="model-pop-a-thinking">
            <div className="model-pop-a-thinking-head">
              <span className="model-pop-a-thinking-title">{L("速度", "Speed")}</span>
              <span className="model-speed-note">{L("下次独立运行生效", "Applies to the next run")}</span>
            </div>
            <div className="model-pop-a-track" role="group" aria-label={L("速度", "Speed")}>
              {(["", "default", "priority"] as const).map((tier) => (
                <button
                  key={tier}
                  type="button"
                  className={serviceTier === tier ? "model-pop-a-pill is-active" : "model-pop-a-pill"}
                  aria-pressed={serviceTier === tier}
                  disabled={tier === "priority" && fastSupported === false}
                  onClick={() => onSelectTier(tier)}
                >
                  {tier === "" ? L("跟随 CLI", "Follow CLI") : tier === "default" ? L("标准", "Standard") : "Fast"}
                </button>
              ))}
            </div>
            {fastSupported === false ? (
              <div className="model-speed-note">
                {L("当前模型不支持 Fast。", "Fast is unavailable for this model. ")}
                {alternative ? (
                  <button type="button" onClick={() => {
                    setQuery("");
                    onSelectModel(alternative.id, alternative.effortLevels?.includes(reasoningEffort) ? reasoningEffort : "", false);
                  }}>
                    {L("切换至 ", "Switch to ")}{alternative.label || alternative.id}
                  </button>
                ) : (
                  <button type="button" onClick={onRefresh}>{L("刷新模型", "Refresh models")}</button>
                )}
              </div>
            ) : (
              <>
                {serviceTier === "priority" && (
                  <div className="model-speed-note">{L("生成更快，可能增加额度消耗或费用。", "Faster generation may increase usage or cost.")}</div>
                )}
                {fastSupported === undefined && (
                  <div className="model-speed-note">{L("实际可用性取决于模型和账号。", "Availability depends on the model and account.")}</div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
