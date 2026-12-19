import type { CSSProperties } from "react";
import antigravityIcon from "../assets/agent-icons/antigravity-color.svg";
import claudeIcon from "../assets/agent-icons/claudecode-color.svg";
import codebuddyIcon from "../assets/agent-icons/codebuddy-color.svg";
import codexIcon from "../assets/agent-icons/codex-color.svg";
import cursorIcon from "../assets/agent-icons/cursor.svg";
import deepseekIcon from "../assets/agent-icons/deepseek-color.svg";
import devinIcon from "../assets/agent-icons/devin.svg";
import geminiIcon from "../assets/agent-icons/geminicli-color.svg";
import grokIcon from "../assets/agent-icons/grok.svg";
import piIcon from "../assets/agent-icons/pi.svg";
import workbuddyIcon from "../assets/agent-icons/workbuddy-color.svg";
import zcodeIcon from "../assets/agent-icons/zcode.png";
import type { LibraryTargetInfo } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { HarnessGlyph, getHarnessInfo } from "./AgentAvatar";
import "./LibraryAgentIcons.css";

interface BrandSpec {
  src: string;
  mono?: boolean;
}

const AGENT_BRAND_ICONS: Record<string, BrandSpec> = {
  claude: { src: claudeIcon },
  codex: { src: codexIcon },
  agy: { src: antigravityIcon },
  antigravity: { src: antigravityIcon },
  gemini: { src: geminiIcon },
  devin: { src: devinIcon, mono: true },
  dsh: { src: deepseekIcon },
  deepseek: { src: deepseekIcon },
  pi: { src: piIcon, mono: true },
  grok: { src: grokIcon, mono: true },
  zcode: { src: zcodeIcon },
  codebuddy: { src: codebuddyIcon },
  workbuddy: { src: workbuddyIcon },
  cursor: { src: cursorIcon, mono: true },
};

export function AgentBrandIcon({
  id,
  name,
  iconUrl,
  size = 16,
  className = "",
}: {
  id: string;
  name?: string;
  iconUrl?: string;
  size?: number;
  className?: string;
}) {
  if (id === "kimi" || id === "opencode") {
    return (
      <span
        className={`lib-ic ${className}`}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <HarnessGlyph adapter={id} size={size} />
      </span>
    );
  }
  const spec = AGENT_BRAND_ICONS[id];
  const dynamicSrc = iconUrl || getHarnessInfo(id).iconUrl;
  if (!spec && dynamicSrc) {
    return (
      <span
        className={`lib-ic ${className}`}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <img src={dynamicSrc} alt="" width={size} height={size} draggable={false} />
      </span>
    );
  }
  if (!spec) {
    const label = (name || id).slice(0, 1).toUpperCase();
    return (
      <span
        className={`lib-ic lib-ic-fallback ${className}`}
        style={{ width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.6)) }}
        aria-hidden="true"
      >
        {label}
      </span>
    );
  }
  if (spec.mono) {
    return (
      <span
        className={`lib-ic is-mono ${className}`}
        style={
          {
            width: size,
            height: size,
            "--lib-mask": `url("${spec.src}")`,
          } as CSSProperties
        }
        aria-hidden="true"
      />
    );
  }
  return (
    <span
      className={`lib-ic ${className}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <img src={spec.src} alt="" width={size} height={size} draggable={false} />
    </span>
  );
}

/**
 * Group targets that share the same underlying file (via `sameAs`) into a single
 * visual entry (e.g., Antigravity + Antigravity CLI -> one chip / row), matching Magpie.
 */
export interface TargetGroup {
  key: string;
  primary: LibraryTargetInfo;
  ids: string[];
  label: string;
  overrideExists: boolean;
  overridePath?: string;
  ownInstrLines: number;
}

export function groupTwinTargets(targets: LibraryTargetInfo[]): TargetGroup[] {
  const safe = targets ?? [];
  const byId = new Map(safe.map((t) => [t.id, t]));
  const seen = new Set<string>();
  const groups: TargetGroup[] = [];

  for (const t of safe) {
    if (seen.has(t.id)) continue;
    const members: LibraryTargetInfo[] = [t];
    seen.add(t.id);
    for (const twinId of t.sameAs ?? []) {
      const twin = byId.get(twinId);
      if (twin && !seen.has(twin.id)) {
        members.push(twin);
        seen.add(twin.id);
      }
    }
    // Prefer the shorter canonical display name (e.g., "Antigravity" over "Antigravity CLI")
    const primary = [...members].sort((a, b) => a.name.length - b.name.length)[0] ?? t;
    const label =
      members.length > 1
        ? members.map((m) => m.name).join(" / ")
        : primary.name;
    const overrideTarget = members.find((m) => m.overrideExists);
    const ownInstrLines = members.reduce((max, m) => Math.max(max, m.ownInstrLines ?? 0), 0);
    groups.push({
      key: members.map((m) => m.id).join("+"),
      primary,
      ids: members.map((m) => m.id),
      label,
      overrideExists: Boolean(overrideTarget),
      overridePath: overrideTarget?.overridePath,
      ownInstrLines,
    });
  }
  return groups;
}

export function AgentHandChips({
  targets,
  selected,
  onChange,
  disabled = false,
  variant = "hand",
  showAll = true,
  allMeansUnpicked = false,
  isAllUnpicked = false,
}: {
  targets: LibraryTargetInfo[];
  selected?: string[] | null;
  onChange: (next: string[], allSelected?: boolean) => void;
  disabled?: boolean;
  variant?: "hand" | "bar";
  showAll?: boolean;
  allMeansUnpicked?: boolean;
  isAllUnpicked?: boolean;
}) {
  const { L } = useI18n();
  const safeTargets = targets ?? [];
  const safeSelected = selected ?? [];
  const groups = groupTwinTargets(safeTargets);
  const allIds = safeTargets.map((t) => t.id);

  const isGroupOn = (g: TargetGroup) =>
    (allMeansUnpicked && isAllUnpicked) || g.ids.some((id) => safeSelected.includes(id));

  const allOn =
    groups.length > 0 &&
    (allMeansUnpicked
      ? isAllUnpicked || groups.every((g) => g.ids.some((id) => safeSelected.includes(id)))
      : groups.every((g) => g.ids.some((id) => safeSelected.includes(id))));

  const handleToggleAll = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (disabled) return;
    if (allOn) {
      onChange([], false);
    } else {
      onChange(allIds, true);
    }
  };

  const handleToggleGroup = (e: React.MouseEvent, g: TargetGroup) => {
    e.stopPropagation();
    if (disabled) return;
    const idSet = new Set(g.ids);
    if (allMeansUnpicked && isAllUnpicked) {
      onChange(
        allIds.filter((id) => !idSet.has(id)),
        false,
      );
      return;
    }
    const currentlyOn = g.ids.some((id) => safeSelected.includes(id));
    if (currentlyOn) {
      onChange(
        safeSelected.filter((id) => !idSet.has(id)),
        false,
      );
    } else {
      const merged = Array.from(new Set([...safeSelected, ...g.ids]));
      const nowAll = allIds.length > 0 && allIds.every((id) => merged.includes(id));
      onChange(merged, allMeansUnpicked ? nowAll : false);
    }
  };

  return (
    <div
      className={`lib-agents ${variant === "hand" ? "is-hand" : "is-bar"}`}
      onClick={(e) => e.stopPropagation()}
    >
      {showAll && groups.length > 1 && (
        <button
          type="button"
          disabled={disabled}
          data-all="1"
          className={`lib-ag is-all${allOn ? " is-on" : ""}`}
          title={allOn ? L("取消全部 Agent", "Deselect all agents") : L("分配给全部 Agent", "Assign to all agents")}
          onClick={handleToggleAll}
        >
          {L("全部", "All")}
        </button>
      )}
      {groups.map((g) => {
        const on = isGroupOn(g);
        const tip = g.overrideExists
          ? L(
              `${g.label} · 检测到覆盖文件 ${g.overridePath ?? ""}`,
              `${g.label} · Override file detected ${g.overridePath ?? ""}`,
            )
          : on
            ? L(`${g.label}（已启用 · 点击取消）`, `${g.label} (Enabled · Click to disable)`)
            : L(`${g.label}（点击启用）`, `${g.label} (Click to enable)`);
        return (
          <button
            key={g.key}
            type="button"
            disabled={disabled}
            aria-pressed={on}
            aria-label={g.label}
            title={tip}
            data-agent={g.primary.id}
            className={`lib-ag${on ? " is-on" : ""}${g.overrideExists ? " is-warn" : ""}`}
            onClick={(e) => handleToggleGroup(e, g)}
          >
            <AgentBrandIcon
              id={g.primary.id}
              name={g.primary.name}
              iconUrl={g.primary.iconUrl}
              size={variant === "hand" ? 14 : 15}
            />
            {variant === "bar" && <span className="lib-ag-name">{g.primary.name}</span>}
          </button>
        );
      })}
    </div>
  );
}
