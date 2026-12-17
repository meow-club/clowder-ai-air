const SHA256_RE = /^[a-fA-F0-9]{64}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;
const ENTRY_EXT_RE = /^\.[A-Za-z0-9][A-Za-z0-9.+-]{0,15}$/;

export const MAX_REQUEST_ID_LENGTH = 128;
export const MAX_INSERT_TEXT_LENGTH = 8000;
export const MAX_TOAST_LENGTH = 500;
export const MAX_PATH_LENGTH = 4096;
export const MAX_WORK_ID_LENGTH = 512;
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
export const BRIDGE_INTENTS = [
  "insertComposerText",
  "openWork",
  "openFile",
  "toast",
  "readScopedContext",
] as const;

export type BridgeIntent = (typeof BRIDGE_INTENTS)[number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isArrayBufferValue(value: unknown): value is ArrayBuffer {
  return value instanceof ArrayBuffer;
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

export function matchesFileExtension(
  filePath: string,
  extensions: readonly string[] | undefined,
): boolean {
  if (typeof filePath !== "string" || filePath.length === 0 || !Array.isArray(extensions)) {
    return false;
  }
  const lowerPath = filePath.toLowerCase();
  return extensions.some((extension) => {
    if (typeof extension !== "string") return false;
    const lowerExtension = extension.toLowerCase();
    return ENTRY_EXT_RE.test(lowerExtension) && lowerPath.endsWith(lowerExtension);
  });
}

export type PluginBridgeRequest =
  | { intent: "insertComposerText"; requestId: string; text: string }
  | { intent: "openWork"; requestId: string; kind: "open"; workId: string }
  | {
      intent: "openWork";
      requestId: string;
      kind: "export";
      sha256: string;
      byteLength: number;
    }
  | { intent: "openFile"; requestId: string; path: string }
  | { intent: "toast"; requestId: string; message: string }
  | { intent: "readScopedContext"; requestId: string };

export type BridgeValidationResult =
  | { kind: "ignore" }
  | { kind: "error"; requestId: string; error: string }
  | { kind: "request"; request: PluginBridgeRequest };

export function validatePluginBridgeEvent(
  source: unknown,
  origin: string,
  data: unknown,
  expectedSource: unknown,
): BridgeValidationResult {
  if (expectedSource === null || expectedSource === undefined || source !== expectedSource) {
    return { kind: "ignore" };
  }
  if (origin !== "null") return { kind: "ignore" };
  if (!isRecord(data)) return { kind: "ignore" };

  const requestId = data.requestId;
  if (
    typeof requestId !== "string" ||
    requestId.length === 0 ||
    requestId.length > MAX_REQUEST_ID_LENGTH ||
    CONTROL_CHARS_RE.test(requestId) ||
    requestId.trim().length === 0
  ) {
    return { kind: "ignore" };
  }

  const intent = data.intent;
  if (typeof intent !== "string" || !(BRIDGE_INTENTS as readonly string[]).includes(intent)) {
    return { kind: "error", requestId, error: "不支持的操作" };
  }

  switch (intent as BridgeIntent) {
    case "insertComposerText": {
      const text = data.text;
      if (typeof text !== "string" || text.trim().length === 0) {
        return { kind: "error", requestId, error: "插入文本无效" };
      }
      if (text.length > MAX_INSERT_TEXT_LENGTH) {
        return { kind: "error", requestId, error: "插入文本过长" };
      }
      return { kind: "request", request: { intent: "insertComposerText", requestId, text } };
    }

    case "openWork": {
      const hasWorkId = data.workId !== undefined;
      const hasBytes = data.bytes !== undefined;
      const hasSha = data.sha256 !== undefined;
      if (hasWorkId) {
        if (hasBytes || hasSha) {
          return { kind: "error", requestId, error: "openWork 参数冲突" };
        }
        const workId = data.workId;
        if (
          typeof workId !== "string" ||
          workId.trim().length === 0 ||
          workId.length > MAX_WORK_ID_LENGTH ||
          !/^[a-zA-Z0-9_-]+$/.test(workId)
        ) {
          return { kind: "error", requestId, error: "作品标识无效" };
        }
        return {
          kind: "request",
          request: { intent: "openWork", requestId, kind: "open", workId },
        };
      }

      const bytesValue = data.bytes;
      if (!isArrayBufferValue(bytesValue)) {
        return { kind: "error", requestId, error: "导出数据无效" };
      }
      if (!bytesValue.byteLength || bytesValue.byteLength > MAX_FILE_BYTES) {
        return { kind: "error", requestId, error: "导出文件过大" };
      }
      const sha256Value = data.sha256;
      if (!isSha256Hex(sha256Value)) {
        return { kind: "error", requestId, error: "文件校验值无效" };
      }
      return {
        kind: "request",
        request: {
          intent: "openWork",
          requestId,
          kind: "export",
          sha256: sha256Value.toLowerCase(),
          byteLength: bytesValue.byteLength,
        },
      };
    }

    case "openFile": {
      const path = data.path;
      if (
        typeof path !== "string" ||
        path.length === 0 ||
        path.length > MAX_PATH_LENGTH ||
        CONTROL_CHARS_RE.test(path) || /[\\:]/.test(path) ||
        path.startsWith("/") || path.split("/").includes("..") ||
        path.trim().length === 0
      ) {
        return { kind: "error", requestId, error: "文件路径无效" };
      }
      return { kind: "request", request: { intent: "openFile", requestId, path } };
    }

    case "toast": {
      const message = data.message;
      if (typeof message !== "string" || message.trim().length === 0) {
        return { kind: "error", requestId, error: "提示内容无效" };
      }
      if (message.length > MAX_TOAST_LENGTH) {
        return { kind: "error", requestId, error: "提示内容过长" };
      }
      return { kind: "request", request: { intent: "toast", requestId, message } };
    }

    case "readScopedContext":
      return { kind: "request", request: { intent: "readScopedContext", requestId } };

    default:
      return { kind: "error", requestId, error: "不支持的操作" };
  }
}
