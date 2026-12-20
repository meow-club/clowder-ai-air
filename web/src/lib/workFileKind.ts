// Shared preview decision for the work library, workbench tab and message cards.
const TEXT_EXT =
  "txt text csv md markdown ts tsx js jsx json yaml yml toml xml html css scss less svg sql go rs py java kt swift sh bash ps1 bat cmd log";
const BINARY_EXT =
  "docx doc pptx ppt xlsx xls rtf odt ods odp epub zip rar 7z gz tgz tar bz2 xz pdf exe dll so dylib bin wasm png jpg jpeg gif webp bmp ico avif mp4 webm mov avi mkv mp3 wav flac ogg m4a woff woff2 ttf otf eot sqlite db class jar apk dmg iso";
const BINARY_MIME =
  /^application\/(pdf|zip|x-zip-compressed|gzip|x-7z-compressed|x-rar-compressed|msword|vnd\.(ms-|openxmlformats-officedocument\.|oasis\.opendocument\.))/;

export function isOfficeDocument(fileName: string): boolean {
  return /\.(docx?|pptx?|xlsx?)$/i.test(fileName);
}

export function resolveWorkFileKind(
  fileName?: string,
  mimeType?: string,
  hasProvider = false,
): "content_provider" | "pdf" | "markdown" | "text" | "unsupported" {
  if (hasProvider) return "content_provider";
  const base = (fileName ?? "").trim().split(/[\\/]/).pop()?.split(/[?#]/)[0].toLowerCase() ?? "";
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1) : "";
  const mime = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  if (ext === "pdf" || mime === "application/pdf") return "pdf";
  if (BINARY_EXT.split(" ").includes(ext) || BINARY_MIME.test(mime)) return "unsupported";
  if (ext === "md" || ext === "markdown" || mime.includes("markdown")) return "markdown";
  return TEXT_EXT.split(" ").includes(ext) || mime.startsWith("text/") ? "text" : "unsupported";
}

export function workDocPreview(fileName?: string, mimeType?: string, excerpt?: string) {
  const kind = resolveWorkFileKind(fileName, mimeType);
  const lines = kind === "pdf" || isOfficeDocument(fileName ?? "")
    ? []
    : (excerpt ?? "").split("\n").map(line => line.trim()).filter(Boolean);
  const lead = lines.length > 1 ? lines.shift() : "";
  return { lead, body: lines.join("\n"), isPdf: kind === "pdf" };
}
