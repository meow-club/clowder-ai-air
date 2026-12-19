import type { Locale } from "./api";

export type AvatarGroupId = "builtin" | "family";

export interface FamilyAvatarItem {
  id: string;
  label: string;
  labelEn: string;
  src: string;
}

export interface FamilyAvatarSubgroup {
  id: string;
  title: string;
  titleEn: string;
  items: readonly FamilyAvatarItem[];
}

/**
 * Curated custom cat-family avatars migrated from clowder-ai
 * (`packages/web/public/avatars/family/catalog.json` + classic kawaii/trio variants).
 * Paths under `/avatars/family/*.png` match clowder-ai verbatim for seamless compatibility.
 */
export const FAMILY_AVATAR_SUBGROUPS: readonly FamilyAvatarSubgroup[] = [
  {
    id: "ragdoll",
    title: "布偶猫 · 宪宪",
    titleEn: "Ragdoll · Clover",
    items: [
      { id: "opus55", label: "宪宪 5.5", labelEn: "Clover 5.5", src: "/avatars/family/opus55.png" },
      { id: "opus5", label: "宪宪 5", labelEn: "Clover 5", src: "/avatars/family/opus5.png" },
      { id: "opus-47", label: "宪宪 4.7", labelEn: "Clover 4.7", src: "/avatars/family/opus-47.png" },
      { id: "fable-5", label: "宪宪 Fable", labelEn: "Clover Fable", src: "/avatars/family/fable-5.png" },
      { id: "sonnet", label: "宪宪 Sonnet", labelEn: "Clover Sonnet", src: "/avatars/family/sonnet.png" },
      { id: "opus", label: "宪宪 初代", labelEn: "Clover Classic", src: "/avatars/family/opus.png" },
      { id: "opus-45", label: "宪宪 4.5", labelEn: "Clover 4.5", src: "/avatars/family/opus-45.png" },
      { id: "opus-kawaii", label: "宪宪 Q版", labelEn: "Clover Kawaii", src: "/avatars/family/opus-kawaii.png" },
    ],
  },
  {
    id: "maine-coon",
    title: "缅因猫 · 砚砚",
    titleEn: "Maine Coon · Inky",
    items: [
      { id: "codex61-sol", label: "小太阳 6.1", labelEn: "Sol 6.1", src: "/avatars/family/codex61-sol.png" },
      { id: "codex6-sol", label: "小太阳 6", labelEn: "Sol 6", src: "/avatars/family/codex6-sol.png" },
      { id: "codex-sol", label: "小太阳", labelEn: "Sol", src: "/avatars/family/codex-sol.png" },
      { id: "codex-astra", label: "小星星", labelEn: "Astra", src: "/avatars/family/codex-astra.png" },
      { id: "codex-luna", label: "小月亮", labelEn: "Luna", src: "/avatars/family/codex-luna.png" },
      { id: "codex6-luna", label: "Luna 6", labelEn: "Luna 6", src: "/avatars/family/codex6-luna.png" },
      { id: "codex-terra", label: "小团团", labelEn: "Terra", src: "/avatars/family/codex-terra.png" },
      { id: "gpt-pro", label: "砚砚 Pro", labelEn: "Inky Pro", src: "/avatars/family/gpt-pro.png" },
      { id: "codex", label: "砚砚 初代", labelEn: "Inky Classic", src: "/avatars/family/codex.png" },
      { id: "spark", label: "Spark", labelEn: "Spark", src: "/avatars/family/spark.png" },
      { id: "codex-kawaii", label: "砚砚 Q版", labelEn: "Inky Kawaii", src: "/avatars/family/codex-kawaii.png" },
      { id: "codex-liquid", label: "砚砚 鱼缸", labelEn: "Inky Fishbowl", src: "/avatars/family/codex-liquid.png" },
    ],
  },
  {
    id: "siamese",
    title: "暹罗猫 · 烁烁",
    titleEn: "Siamese · Lumi",
    items: [
      { id: "gemini38", label: "烁烁 3.8", labelEn: "Lumi 3.8", src: "/avatars/family/gemini38.png" },
      { id: "gemini", label: "烁烁 初代", labelEn: "Lumi Classic", src: "/avatars/family/gemini.png" },
      { id: "gemini25", label: "烁烁 2.5", labelEn: "Lumi 2.5", src: "/avatars/family/gemini25.png" },
      { id: "gemini-kawaii", label: "烁烁 Q版", labelEn: "Lumi Kawaii", src: "/avatars/family/gemini-kawaii.png" },
    ],
  },
  {
    id: "other",
    title: "其他猫猫",
    titleEn: "Other Cats",
    items: [
      { id: "kimi", label: "墨墨", labelEn: "Smudge", src: "/avatars/family/kimi.png" },
      { id: "glm52", label: "小狸花", labelEn: "Dragon Li", src: "/avatars/family/glm52.png" },
      { id: "antigravity", label: "斑斑", labelEn: "Spots", src: "/avatars/family/antigravity.png" },
      { id: "antig-opus", label: "斑斑 Opus", labelEn: "Spots Opus", src: "/avatars/family/antig-opus.png" },
      { id: "opencode", label: "金哥", labelEn: "Goldie", src: "/avatars/family/opencode.png" },
      { id: "keeper", label: "三猫合影", labelEn: "Keeper Trio", src: "/avatars/family/keeper.png" },
      { id: "dsh", label: "鲸鲸", labelEn: "Finn", src: "/avatars/family/dsh.png" },
    ],
  },
];

export const FAMILY_AVATARS: readonly FamilyAvatarItem[] = FAMILY_AVATAR_SUBGROUPS.flatMap(
  (group) => group.items,
);

const FAMILY_AVATAR_SRC_SET = new Set(FAMILY_AVATARS.map((item) => item.src));

export function isFamilyAvatar(avatar: string | undefined | null): boolean {
  const value = (avatar ?? "").trim();
  return value !== "" && FAMILY_AVATAR_SRC_SET.has(value);
}

export function getInitialAvatarGroup(avatar: string | undefined | null): AvatarGroupId {
  return isFamilyAvatar(avatar) ? "family" : "builtin";
}

export function localizeFamilyAvatarLabel(item: FamilyAvatarItem, locale: Locale): string {
  return locale === "en" ? item.labelEn : item.label;
}

export function localizeFamilySubgroupTitle(group: FamilyAvatarSubgroup, locale: Locale): string {
  return locale === "en" ? group.titleEn : group.title;
}
