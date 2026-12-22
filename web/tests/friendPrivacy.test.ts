import assert from "node:assert/strict";
import test from "node:test";
import { isFlatFriendTopicMessage, parseFriendDeviceIdFromPeerTopic, effectiveReplyPolicy, countUnicodeRunes, normalizeShareNoteForSave, sanitizeShareNoteInput } from "../src/lib/friendPrivacy.ts";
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

test("only a matching friend topic unfolds its own DMs and public friend events", () => {
  const key = "clowder:friend:dev1";
  const dm = { channel: "dm", peerTopicId: "friend:dev1" } as const;
  assert.equal(isFlatFriendTopicMessage(dm, key), true);
  assert.equal(isFlatFriendTopicMessage(dm), false);
  assert.equal(isFlatFriendTopicMessage(dm, key + "2"), false);
  assert.equal(isFlatFriendTopicMessage({ channel: "public", eventMeta: { eventType: "friend_message" } }, key), true);
  assert.equal(isFlatFriendTopicMessage({ channel: "public" }, key), false);
  assert.equal(parseFriendDeviceIdFromPeerTopic(dm.peerTopicId), "dev1");
  assert.equal(parseFriendDeviceIdFromPeerTopic("topic-123"), "");
});
