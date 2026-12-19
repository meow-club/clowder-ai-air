import { createContext, useContext } from "react";
import type { CatCafePreset, UIStyle } from "./api";

export const AVATAR_GLYPH_SENTINEL = "glyph:";
export const UI_STYLE_STORAGE_KEY = "clowder-ui-style";

/** Fallback mirror of backend BuiltinCatCafePresets (synced live from GET /api/v1/ui-style). */
export const DEFAULT_CAT_CAFE_PRESETS: CatCafePreset[] = [
  {
    adapter: "claude",
    nickname: "宪宪",
    breed: "布偶猫",
    minimalName: "Claude",
    avatar: "/avatars/cats/claude.jpg",
    accentColor: "#9B7EBD",
  },
  {
    adapter: "codex",
    nickname: "砚砚",
    breed: "缅因猫",
    minimalName: "Codex",
    avatar: "/avatars/cats/codex.jpg",
    accentColor: "#5B8C5A",
  },
  {
    adapter: "antigravity",
    nickname: "斑斑",
    breed: "孟加拉猫",
    minimalName: "Antigravity",
    avatar: "/avatars/cats/antigravity.jpg",
    accentColor: "#D4853A",
  },
  {
    adapter: "pi",
    nickname: "派派",
    breed: "橘白短毛猫",
    minimalName: "Pi",
    avatar: "/avatars/cats/pi.jpg",
    accentColor: "#10B981",
  },
  {
    adapter: "kimi",
    nickname: "墨墨",
    breed: "梵花猫",
    minimalName: "Kimi",
    avatar: "/avatars/cats/kimi.jpg",
    accentColor: "#6B6F9E",
  },
  {
    adapter: "opencode",
    nickname: "金哥",
    breed: "金渐层",
    minimalName: "OpenCode",
    avatar: "/avatars/cats/opencode.jpg",
    accentColor: "#C8A951",
  },
  {
    adapter: "deepseek",
    nickname: "鲸鲸",
    breed: "深海小鲸猫",
    minimalName: "DeepSeek",
    avatar: "/avatars/cats/deepseek.jpg",
    accentColor: "#3B7EA1",
  },
  {
    adapter: "grok",
    nickname: "黑豆",
    breed: "孟买黑猫",
    minimalName: "Grok",
    avatar: "/avatars/cats/grok.jpg",
    accentColor: "#57534E",
  },
  {
    adapter: "devin",
    nickname: "丁丁",
    breed: "奶牛美短猫",
    minimalName: "Devin",
    avatar: "/avatars/cats/devin.jpg",
    accentColor: "#21C19A",
  },
  {
    adapter: "gemini",
    nickname: "烁烁",
    breed: "暹罗猫",
    minimalName: "Gemini",
    avatar: "/avatars/cats/gemini.jpg",
    accentColor: "#5B9BD5",
  },
];

export function readCachedUIStyle(): UIStyle {
  if (typeof window === "undefined") return "catcafe";
  try {
    const raw = localStorage.getItem(UI_STYLE_STORAGE_KEY);
    return raw === "minimal" ? "minimal" : "catcafe";
  } catch {
    return "catcafe";
  }
}

export function writeCachedUIStyle(style: UIStyle): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(UI_STYLE_STORAGE_KEY, style);
  } catch {
    // ignore storage errors
  }
}

export interface UIStyleContextValue {
  uiStyle: UIStyle;
  presets: CatCafePreset[];
}

export const UIStyleContext = createContext<UIStyleContextValue>({
  uiStyle: "catcafe",
  presets: DEFAULT_CAT_CAFE_PRESETS,
});

export function useUIStyle(): UIStyleContextValue {
  return useContext(UIStyleContext);
}

export function findCatCafePreset(
  presets: CatCafePreset[],
  adapter: string,
): CatCafePreset | undefined {
  const key = adapter.trim().toLowerCase();
  return presets.find((p) => p.adapter === key);
}

export interface StyleCopy {
  brandTitle: string;
  draftHeading: string;
  membersNavLabel: string;
  membersTitle: string;
  memberProfileTabLabel: string;
  addMemberLabel: string;
  emptyMembersLabel: string;
  emptyTopicsLabel: string;
  emptyTopicTitle: string;
  emptyTopicHintSuffix: string;
  composerDraftPlaceholder: string;
  composerWorkingPlaceholder: string;
  composerProjectPlaceholder: string;
  composerDefaultPlaceholder: string;
}

export function getStyleCopy(style: UIStyle): StyleCopy {
  if (style === "catcafe") {
    return {
      brandTitle: "猫咖 · Clowder",
      draftHeading: "今天想找猫猫聊什么？",
      membersNavLabel: "店里的猫",
      membersTitle: "店里的猫",
      memberProfileTabLabel: "猫猫画像",
      addMemberLabel: "招新猫",
      emptyMembersLabel: "店里还没有猫",
      emptyTopicsLabel: "还没有话题，点「新话题」开一桌",
      emptyTopicTitle: "喊一只猫开始聊聊",
      emptyTopicHintSuffix: "点名喊猫，也可在右侧「文件」面板随时引用文件。",
      composerDraftPlaceholder: "说说想做什么，粘贴截图/文件，或用 @ 喊猫开工，发送即建话题…",
      composerWorkingPlaceholder: "猫猫干活中，直接输入或粘贴截图即可实时插话纠偏（@某只 指定对象）…",
      composerProjectPlaceholder: "直接说话、粘贴截图/文件，@ 喊猫干活，# 引用仓库文件…",
      composerDefaultPlaceholder: "直接说话、粘贴截图/文件，或用 @ 喊猫干活（Enter 发送，Shift+Enter 换行）…",
    };
  }
  return {
    brandTitle: "Clowder AI",
    draftHeading: "这次聊什么？",
    membersNavLabel: "团队成员",
    membersTitle: "团队成员",
    memberProfileTabLabel: "成员画像",
    addMemberLabel: "新建成员",
    emptyMembersLabel: "暂无团队成员",
    emptyTopicsLabel: "暂无话题，点「新话题」新建",
    emptyTopicTitle: "开始这段话题",
    emptyTopicHintSuffix: "点名成员，也可在右侧「文件」面板随时引用文件。",
    composerDraftPlaceholder: "直接描述任务，或粘贴截图/文件、用 @ 呼叫成员，发送即创建话题…",
    composerWorkingPlaceholder: "成员活跃中，直接输入或粘贴截图即可实时插话纠偏（@某人 指定对象）…",
    composerProjectPlaceholder: "直接说话、粘贴截图/文件，@ 呼叫成员，# 引用仓库文件…",
    composerDefaultPlaceholder: "直接说话、粘贴截图/文件，或用 @ 呼叫成员（Enter 发送，Shift+Enter 换行）…",
  };
}
