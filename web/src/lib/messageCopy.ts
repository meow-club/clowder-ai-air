import type { Attachment } from "./api";
import { tr } from "./i18n.ts";

export type UserPrimaryCopyMode = "none" | "text" | "single-image" | "composite";

function formatAttachmentMeta(att: Attachment): string {
  if (att.lines && att.lines > 0) {
    return tr(`${att.lines} 行`, `${att.lines} ${att.lines === 1 ? "line" : "lines"}`);
  }
  if (att.size < 1024) return `${att.size} B`;
  if (att.size < 1024 * 1024) return `${(att.size / 1024).toFixed(1)} KB`;
  return `${(att.size / (1024 * 1024)).toFixed(1)} MB`;
}

export function getAttachmentCopyText(att: Attachment): string {
  const path = att.path?.trim();
  if (path) return path;
  return att.name;
}

export function getUserPrimaryCopyMode(
  content: string,
  attachments?: readonly Attachment[],
): UserPrimaryCopyMode {
  const hasText = content.trim().length > 0;
  const atts = attachments ?? [];
  if (!hasText && atts.length === 0) return "none";
  if (hasText && atts.length === 0) return "text";
  if (!hasText && atts.length === 1 && Boolean(atts[0].isImage && atts[0].url)) {
    return "single-image";
  }
  return "composite";
}

export function formatUserMessageCopyText(
  content: string,
  attachments?: readonly Attachment[],
): string {
  const hasText = content.trim().length > 0;
  const atts = attachments ?? [];
  if (atts.length === 0) return content;

  if (!hasText && atts.length === 1) {
    return getAttachmentCopyText(atts[0]);
  }

  const lines = atts.map((att) => {
    const kind = att.isImage ? tr("图片", "Image") : tr("文件", "File");
    const meta = att.isImage ? "" : ` (${formatAttachmentMeta(att)})`;
    const path = att.path?.trim();
    if (path) {
      return `- [${kind}] ${att.name}${meta} -> \`${path}\``;
    }
    return `- [${kind}] ${att.name}${meta}`;
  });

  if (!hasText) return lines.join("\n");
  return `${content}\n\n${lines.join("\n")}`;
}

export async function writeTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below.
  }
  if (typeof document === "undefined") return false;
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export async function copyImageUrlToClipboard(src: string): Promise<boolean> {
  if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) return false;
  const resp = await fetch(src);
  if (!resp.ok) return false;
  const blob = await resp.blob();
  const pngBlob =
    blob.type === "image/png"
      ? blob
      : await new Promise<Blob>((resolve, reject) => {
          const img = new Image();
          img.crossOrigin = "anonymous";
          const objectUrl = URL.createObjectURL(blob);
          img.onload = () => {
            try {
              const canvas = document.createElement("canvas");
              canvas.width = img.naturalWidth;
              canvas.height = img.naturalHeight;
              const ctx = canvas.getContext("2d");
              if (!ctx) {
                reject(new Error("canvas unavailable"));
                return;
              }
              ctx.drawImage(img, 0, 0);
              canvas.toBlob(
                (out) => (out ? resolve(out) : reject(new Error("toBlob failed"))),
                "image/png",
              );
            } finally {
              URL.revokeObjectURL(objectUrl);
            }
          };
          img.onerror = () => {
            URL.revokeObjectURL(objectUrl);
            reject(new Error("image load failed"));
          };
          img.src = objectUrl;
        });
  await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
  return true;
}

export async function fetchAttachmentsAsFiles(
  attachments: readonly Attachment[],
): Promise<{ files: File[]; fallbackPaths: string[] }> {
  const files: File[] = [];
  const fallbackPaths: string[] = [];

  for (const att of attachments) {
    if (att.url) {
      try {
        const resp = await fetch(att.url);
        if (resp.ok) {
          const blob = await resp.blob();
          const type = blob.type || att.mimeType || "application/octet-stream";
          files.push(new File([blob], att.name, { type }));
          continue;
        }
      } catch {
        // Fall back to local path below when fetch fails.
      }
    }
    if (att.path?.trim()) {
      fallbackPaths.push(att.path.trim());
    }
  }

  return { files, fallbackPaths };
}
