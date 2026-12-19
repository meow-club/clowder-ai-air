import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MESSAGES_EN, MESSAGES_ZH, translate, type MessageKey } from "../src/lib/i18n.ts";
import { buildMentionAliasTable, findInlineTokensInText } from "../src/lib/composerHighlight.ts";
import type { Agent, CatCafePreset } from "../src/lib/api.ts";

describe("i18n foundation", () => {
  it("keeps zh-CN and en dictionaries 1:1 with matching interpolation placeholders", () => {
    const zhKeys = Object.keys(MESSAGES_ZH) as MessageKey[];
    const enKeys = Object.keys(MESSAGES_EN) as MessageKey[];
    assert.deepEqual(enKeys.sort(), zhKeys.sort());

    const placeholderRe = /\{([a-zA-Z0-9_]+)\}/g;
    for (const k of zhKeys) {
      assert.ok(MESSAGES_ZH[k].trim().length > 0, `empty zh message for ${k}`);
      assert.ok(MESSAGES_EN[k].trim().length > 0, `empty en message for ${k}`);
      const zhVars = Array.from(MESSAGES_ZH[k].matchAll(placeholderRe), (m) => m[1]).sort();
      const enVars = Array.from(MESSAGES_EN[k].matchAll(placeholderRe), (m) => m[1]).sort();
      assert.deepEqual(enVars, zhVars, `placeholder mismatch for ${k}`);
    }

    assert.equal(
      translate("en", "general.language.hintAuto", { resolved: "English" }),
      "Follows host (active: English)",
    );
    assert.equal(
      translate("zh-CN", "general.language.hintAuto", { resolved: "简体中文" }),
      "跟随主机（当前：简体中文）",
    );
  });

  it("prioritizes custom member names over bilingual default cat names in mention highlighting", () => {
    const presets: CatCafePreset[] = [
      {
        adapter: "codex",
        nickname: "砚砚",
        nicknameEn: "Inky",
        breed: "缅因猫",
        breedEn: "Maine Coon",
        minimalName: "Codex",
        avatar: "/avatars/cats/codex.jpg",
        accentColor: "#5B8C5A",
      },
      {
        adapter: "claude",
        nickname: "宪宪",
        nicknameEn: "Clover",
        breed: "布偶猫",
        breedEn: "Ragdoll",
        minimalName: "Claude",
        avatar: "/avatars/cats/claude.jpg",
        accentColor: "#9B7EBD",
      },
    ];
    const codexDefault: Agent = {
      id: "codex",
      name: "Inky",
      displayName: "Inky",
      customName: false,
      avatar: "",
      color: "#5B8C5A",
      adapter: "codex",
      model: "",
      aliases: [],
      available: true,
    };
    const claudeCustomInky: Agent = {
      id: "claude",
      name: "Inky",
      displayName: "Inky",
      customName: true,
      avatar: "",
      color: "#9B7EBD",
      adapter: "claude",
      model: "",
      aliases: [],
      available: true,
    };

    const table = buildMentionAliasTable([codexDefault, claudeCustomInky], presets);
    const hits = findInlineTokensInText("ask @Inky and @砚砚", table);
    const mentions = hits.filter((h) => h.kind === "mention");
    assert.equal(mentions.length, 2);
    assert.equal(mentions[0].agent?.id, "claude", "@Inky must match custom-named claude");
    assert.equal(mentions[1].agent?.id, "codex", "@砚砚 must still route to codex");
  });
});
