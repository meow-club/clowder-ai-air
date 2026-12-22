import assert from "node:assert/strict";
import test from "node:test";
import {
  countUnicodeRunes,
  effectiveReplyPolicy,
  isFlatFriendTopicMessage,
  isFriendDMMessage,
  normalizeShareNoteForSave,
  parseFriendDeliveryResult,
  parseFriendDeviceIdFromPeerTopic,
  resolveFriendApprovalDeliveryState,
  resolveFriendOwnerTrustState,
  sanitizeShareNoteInput,
} from "../src/lib/friendPrivacy.ts";

test("effectiveReplyPolicy defaults legacy friends to auto and fails closed on unknown values", () => {
  assert.equal(effectiveReplyPolicy(undefined), "auto");
  assert.equal(effectiveReplyPolicy(""), "auto");
  assert.equal(effectiveReplyPolicy("auto"), "auto");
  assert.equal(effectiveReplyPolicy("ask_before_send"), "ask_before_send");
  assert.equal(effectiveReplyPolicy("unknown_mode"), "ask_before_send");
});

test("shareNote normalization converts newlines to spaces, strips control chars, and counts Unicode runes", () => {
  assert.equal(sanitizeShareNoteInput("a\r\nb\nc\u0007d"), "a b cd");
  assert.equal(normalizeShareNoteForSave("  仅聊接口\n不提密钥  "), "仅聊接口 不提密钥");
  assert.equal(countUnicodeRunes("你好🐱"), 3);
  assert.equal(countUnicodeRunes("a".repeat(201)), 201);
});

test("execResultJson parsing resolves delivered, offline, and unknown states cleanly", () => {
  assert.deepEqual(
    parseFriendDeliveryResult(JSON.stringify({ deliveryState: "delivered", via: "lan", latencyMs: 12 })),
    {
      deliveryState: "delivered",
      friendDeviceId: undefined,
      friendName: undefined,
      targetCat: undefined,
      threadId: undefined,
      topicId: undefined,
      via: "lan",
      latencyMs: 12,
      offline: undefined,
      error: undefined,
    },
  );
  assert.equal(
    resolveFriendApprovalDeliveryState({
      actionType: "friend.send",
      status: "approved",
      execStatus: "failed",
      execResultJson: JSON.stringify({ deliveryState: "offline", offline: true }),
    }),
    "offline",
  );
  assert.equal(
    resolveFriendApprovalDeliveryState({
      actionType: "friend.send",
      status: "approved",
      execStatus: "succeeded",
      execResultJson: JSON.stringify({ deliveryState: "unknown", error: "EOF" }),
    }),
    "unknown",
  );
  assert.equal(parseFriendDeliveryResult("not json"), null);
  assert.equal(
    resolveFriendApprovalDeliveryState({
      actionType: "friend.send",
      status: "pending",
      execStatus: "none",
      execResultJson: JSON.stringify({ deliveryState: "delivered" }),
    }),
    null,
  );
});

test("flat friend topic message matching requires exact externalKey === clowder:<peerTopicId>", () => {
  const dm = {
    channel: "dm" as const,
    peerTopicId: "friend:dev_abc123",
    eventMeta: undefined,
  };
  assert.equal(isFriendDMMessage(dm), true);
  assert.equal(parseFriendDeviceIdFromPeerTopic(dm.peerTopicId), "dev_abc123");
  assert.equal(isFlatFriendTopicMessage(dm, "clowder:friend:dev_abc123"), true);
  assert.equal(isFlatFriendTopicMessage(dm, "clowder:friend:other"), false);
  assert.equal(isFlatFriendTopicMessage(dm, undefined), false);
  assert.equal(
    isFlatFriendTopicMessage({ channel: "public", peerTopicId: "friend:dev_abc123" }, "clowder:friend:dev_abc123"),
    false,
  );
});

test("resolveFriendOwnerTrustState distinguishes embedded desktop, attached desktop, mobile relay, and web", () => {
  assert.deepEqual(
    resolveFriendOwnerTrustState({ isRemote: true, isDesktop: false }),
    { trusted: true, kind: "mobile" },
  );
  assert.deepEqual(
    resolveFriendOwnerTrustState({ isRemote: false, isDesktop: true, canApproveFriendActions: true }),
    { trusted: true, kind: "desktop" },
  );
  assert.deepEqual(
    resolveFriendOwnerTrustState({ isRemote: false, isDesktop: true, canApproveFriendActions: false }),
    { trusted: false, kind: "attached_desktop" },
  );
  assert.deepEqual(
    resolveFriendOwnerTrustState({ isRemote: false, isDesktop: false }),
    { trusted: false, kind: "web" },
  );
});
