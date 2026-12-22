import assert from "node:assert/strict";
import test from "node:test";
import { effectiveReplyPolicy, countUnicodeRunes, normalizeShareNoteForSave, sanitizeShareNoteInput } from "../src/lib/friendPrivacy.ts";
test("shareNote normalization converts newlines to spaces, strips control chars, and counts Unicode runes", () => {
  assert.equal(sanitizeShareNoteInput("a\r\nb\nc\u0007d"), "a b cd");
  assert.equal(normalizeShareNoteForSave("  仅聊接口\n不提密钥  "), "仅聊接口 不提密钥");
  assert.equal(countUnicodeRunes("你好🐱"), 3);
  assert.equal(countUnicodeRunes("a".repeat(201)), 201);
});

test("legacy friends send automatically and unknown policies require confirmation", () => {
  for (const value of [undefined, "", "auto"]) assert.equal(effectiveReplyPolicy(value), "auto");
  for (const value of ["ask_before_send", "future"]) assert.equal(effectiveReplyPolicy(value), "ask_before_send");
});
