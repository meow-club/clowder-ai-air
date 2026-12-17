import test from "node:test";
import assert from "node:assert/strict";
import { validatePluginBridgeEvent, matchesFileExtension, MAX_INSERT_TEXT_LENGTH } from "../src/components/PluginSlotFrame.bridge.ts";
test("文件后缀匹配不区分大小写", () => {
  assert.equal(matchesFileExtension("C:\\docs\\报告.DOCX", [".docx"]), true);
  assert.equal(matchesFileExtension("a.PDF", [".docx", ".pdf"]), true);
  assert.equal(matchesFileExtension("a.docx.bak", [".docx"]), false);
  assert.equal(matchesFileExtension("a.docx", undefined), false);
  assert.equal(matchesFileExtension("a.docx", ["docx"]), false);
});

test("桥只接受可信来源、opaque origin 和白名单字段", () => {
  const iframeWindow: unknown = {};
  const requestId = "req-1";

  assert.deepEqual(
    validatePluginBridgeEvent({}, "null", { requestId, intent: "toast", message: "hi" }, iframeWindow),
    { kind: "ignore" },
  );
  assert.deepEqual(
    validatePluginBridgeEvent(
      iframeWindow,
      "https://example.invalid",
      { requestId, intent: "toast", message: "hi" },
      iframeWindow,
    ),
    { kind: "ignore" },
  );
  assert.deepEqual(
    validatePluginBridgeEvent(iframeWindow, "null", { intent: "toast", message: "hi" }, iframeWindow),
    { kind: "ignore" },
  );

  const toast = validatePluginBridgeEvent(
    iframeWindow,
    "null",
    { requestId, intent: "toast", message: "已复制" },
    iframeWindow,
  );
  assert.deepEqual(toast, {
    kind: "request",
    request: { intent: "toast", requestId, message: "已复制" },
  });

  const read = validatePluginBridgeEvent(
    iframeWindow,
    "null",
    { requestId, intent: "readScopedContext" },
    iframeWindow,
  );
  assert.deepEqual(read, {
    kind: "request",
    request: { intent: "readScopedContext", requestId },
  });

  const unknown = validatePluginBridgeEvent(
    iframeWindow,
    "null",
    { requestId, intent: "eval", code: "1" },
    iframeWindow,
  );
  assert.equal(unknown.kind, "error");

  const tooLongText = validatePluginBridgeEvent(
    iframeWindow,
    "null",
    { requestId, intent: "insertComposerText", text: "a".repeat(MAX_INSERT_TEXT_LENGTH + 1) },
    iframeWindow,
  );
  assert.equal(tooLongText.kind, "error");

  const wrongType = validatePluginBridgeEvent(
    iframeWindow,
    "null",
    { requestId, intent: "insertComposerText", text: 42 },
    iframeWindow,
  );
  assert.equal(wrongType.kind, "error");

  const open = validatePluginBridgeEvent(
    iframeWindow,
    "null",
    { requestId, intent: "openWork", workId: "work-1" },
    iframeWindow,
  );
  assert.deepEqual(open, {
    kind: "request",
    request: { intent: "openWork", requestId, kind: "open", workId: "work-1" },
  });

  const digest = "a".repeat(64);
  const bytes = new ArrayBuffer(4);
  const exported = validatePluginBridgeEvent(
    iframeWindow,
    "null",
    { requestId, intent: "openWork", bytes, sha256: digest.toUpperCase() },
    iframeWindow,
  );
  assert.deepEqual(exported, {
    kind: "request",
    request: {
      intent: "openWork",
      requestId,
      kind: "export",
      sha256: digest,
      byteLength: 4,
    },
  });

  const conflict = validatePluginBridgeEvent(
    iframeWindow,
    "null",
    { requestId, intent: "openWork", workId: "work-1", bytes, sha256: digest },
    iframeWindow,
  );
  assert.equal(conflict.kind, "error");

  const badBytes = validatePluginBridgeEvent(
    iframeWindow,
    "null",
    { requestId, intent: "openWork", bytes: new Uint8Array(4), sha256: digest },
    iframeWindow,
  );
  assert.equal(badBytes.kind, "error");

  const file = validatePluginBridgeEvent(
    iframeWindow,
    "null",
    { requestId, intent: "openFile", path: "docs/report.docx" },
    iframeWindow,
  );
  assert.deepEqual(file, {
    kind: "request",
    request: { intent: "openFile", requestId, path: "docs/report.docx" },
  });
});
