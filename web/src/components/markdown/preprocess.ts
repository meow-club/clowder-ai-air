export interface FrontmatterEntry {
  key: string;
  value: string;
}

export type ContentSegment =
  | { kind: "frontmatter"; raw: string; entries: FrontmatterEntry[] }
  | { kind: "markdown"; text: string; unclosedFence?: boolean }
  | { kind: "visual"; file: string; title?: string };

export interface PreprocessResult {
  segments: ContentSegment[];
}

const MAX_VISUALS_PER_MESSAGE = 8;

const VISUAL_DIRECTIVE_RE =
  /^\s*::(?:clowder|orca)-visual\{([^}]*)\}\s*$/;

const ATTR_RE = /(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const SAFE_VISUAL_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.html?$/i;

const FRONTMATTER_KEY_RE = /^([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*:(.*)$/;

/**
 * Extracts a valid leading YAML frontmatter block (`---\nkey: value\n---`) so
 * CommonMark does not misinterpret the closing `---` as a Setext H2 underline.
 */
function extractLeadingFrontmatter(
  lines: string[],
): { raw: string; entries: FrontmatterEntry[]; bodyStartLine: number } | null {
  if (lines.length < 3) return null;
  if (lines[0].trim() !== "---") return null;

  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "---" || t === "...") {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx <= 1) return null;

  const yamlLines = lines.slice(1, closeIdx);
  let hasTopLevelKey = false;
  const entries: FrontmatterEntry[] = [];

  for (const rawLine of yamlLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    // Indented continuation or YAML list item
    if (/^[ \t]+/.test(rawLine) || /^-\s+/.test(trimmed)) {
      if (entries.length > 0) {
        const prev = entries[entries.length - 1];
        const piece = trimmed.replace(/^-\s+/, "• ");
        prev.value = prev.value ? `${prev.value}\n${piece}` : piece;
      }
      continue;
    }

    const km = rawLine.match(FRONTMATTER_KEY_RE);
    if (!km) {
      // Non-YAML prose line between `---` horizontal rules: abort frontmatter extraction.
      return null;
    }
    hasTopLevelKey = true;
    const key = km[1].trim();
    let val = km[2].trim();
    if (val === "|" || val === ">" || val === "|-" || val === ">-") {
      val = "";
    } else if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    entries.push({ key, value: val });
  }

  if (!hasTopLevelKey) return null;
  return {
    raw: yamlLines.join("\n"),
    entries,
    bodyStartLine: closeIdx + 1,
  };
}

/**
 * Prepares raw agent/user markdown for safe, streaming-friendly rendering:
 * 1. Extracts leading YAML frontmatter into a dedicated collapsible segment.
 * 2. Splits standalone ::clowder-visual{...} / ::orca-visual{...} directives outside fences.
 * 3. Converts \(...\) and \[...\] math delimiters outside code spans/fences to $/$$,
 *    preserving blockquote/list prefixes and guarding non-math inline currency/env `$`.
 * 4. Marks segments ending with an unclosed fenced block during streaming.
 */
export function preprocessMarkdown(raw: string, streaming = false): PreprocessResult {
  if (!raw) return { segments: [] };

  const text = raw.replace(/\r\n/g, "\n");

  const lines = text.split("\n");
  const segments: ContentSegment[] = [];
  let buf: string[] = [];
  let visualCount = 0;

  let startLine = 0;
  const fm = extractLeadingFrontmatter(lines);
  if (fm) {
    segments.push({
      kind: "frontmatter",
      raw: fm.raw,
      entries: fm.entries,
    });
    startLine = fm.bodyStartLine;
  }

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  const flushMarkdown = (unclosed = false) => {
    if (buf.length === 0) return;
    const joined = buf.join("\n");
    buf = [];
    if (!joined.trim()) return;
    segments.push({
      kind: "markdown",
      text: normalizeMathOutsideCode(joined),
      unclosedFence: unclosed,
    });
  };

  for (let i = startLine; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);

    if (!inFence && fenceMatch) {
      inFence = true;
      fenceChar = fenceMatch[1][0];
      fenceLen = fenceMatch[1].length;
      // Preserve ```html preview / interactive flags across rehype-raw + sanitize.
      const info = fenceMatch[2].trim();
      if (/^(?:html|htm)\s+(?:preview|interactive|live|widget|render)\b/i.test(info)) {
        buf.push(`${fenceMatch[1]}html-preview`);
      } else {
        buf.push(line);
      }
      continue;
    }

    if (inFence) {
      buf.push(line);
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }

    if (visualCount < MAX_VISUALS_PER_MESSAGE) {
      const m = line.match(VISUAL_DIRECTIVE_RE);
      if (m) {
        const parsed = parseVisualAttrs(m[1]);
        if (parsed && SAFE_VISUAL_FILE_RE.test(parsed.file)) {
          flushMarkdown(false);
          segments.push({
            kind: "visual",
            file: parsed.file,
            title: parsed.title,
          });
          visualCount++;
          continue;
        }
      }
    }

    buf.push(line);
  }

  flushMarkdown(inFence && streaming);
  return { segments };
}

function parseVisualAttrs(raw: string): { file: string; title?: string } | null {
  let file = "";
  let title: string | undefined;
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(raw)) !== null) {
    const key = m[1].toLowerCase();
    const val = (m[2] ?? m[3] ?? "").trim();
    if (key === "file") file = val;
    else if (key === "title" && val) title = val;
  }
  if (!file) return null;
  return { file, title };
}

/**
 * Converts LaTeX \(...\) and \[...\] delimiters into remark-math compatible $...$ and $$...$$
 * while leaving fenced code blocks and inline backtick spans untouched.
 */
function normalizeMathOutsideCode(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  let nonCodeChunk: string[] = [];
  const flushChunk = () => {
    if (nonCodeChunk.length === 0) return;
    out.push(convertMathInText(nonCodeChunk.join("\n")));
    nonCodeChunk = [];
  };

  for (const line of lines) {
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (!inFence && fenceMatch) {
      flushChunk();
      inFence = true;
      fenceChar = fenceMatch[1][0];
      fenceLen = fenceMatch[1].length;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    nonCodeChunk.push(line);
  }
  flushChunk();
  return out.join("\n");
}

const CJK_OR_FULLWIDTH_PUNCT_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;
const LATEX_TEXT_CMD_RE = /\\(?:text|mathrm|mathbf|mathit|mathsf|mathtt|mbox|operatorname)\s*\{[^{}]*\}/g;

function extractContainerContinuationPrefix(beforeOnLine: string): {
  prefix: string;
  hasTextBefore: boolean;
} {
  const bq = beforeOnLine.match(/^([ \t]*(?:>[ \t]*)+)(.*)$/);
  if (bq) {
    const rest = bq[2];
    const listInBq = rest.match(/^([ \t]*(?:[-*+]|\d+[.)])[ \t]+)(.*)$/);
    if (listInBq) {
      return {
        prefix: `${bq[1]}${" ".repeat(listInBq[1].length)}`,
        hasTextBefore: listInBq[2].trim().length > 0,
      };
    }
    return { prefix: bq[1], hasTextBefore: rest.trim().length > 0 };
  }
  const list = beforeOnLine.match(/^([ \t]*(?:[-*+]|\d+[.)])[ \t]+)(.*)$/);
  if (list) {
    return {
      prefix: " ".repeat(list[1].length),
      hasTextBefore: list[2].trim().length > 0,
    };
  }
  const indent = beforeOnLine.match(/^([ \t]*)(.*)$/);
  return {
    prefix: indent ? indent[1] : "",
    hasTextBefore: Boolean(indent && indent[2].trim().length > 0),
  };
}

function stripLeadingBlockquoteMarkers(line: string, quoteDepth: number): string {
  let out = line;
  for (let i = 0; i < quoteDepth; i++) {
    const m = out.match(/^[ \t]*>[ \t]?(.*)$/);
    if (!m) break;
    out = m[1];
  }
  return out;
}

function isEscapedAt(line: string, idx: number): boolean {
  let backslashes = 0;
  for (let k = idx - 1; k >= 0 && line[k] === "\\"; k--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}

function isValidInlineMathContent(inner: string): boolean {
  if (!inner) return false;
  if (/^\s|\s$/.test(inner)) return false;
  const withoutLatexText = inner.replace(LATEX_TEXT_CMD_RE, "");
  if (CJK_OR_FULLWIDTH_PUNCT_RE.test(withoutLatexText)) return false;
  return true;
}

/**
 * Escapes standalone/non-math single `$` characters (e.g. `$10 ... $20`, `$HOME and $PATH`)
 * into `\$` before `remark-math` parses them, while preserving real inline math (`$x+1$`,
 * `$O(n \log n)$`, `$\text{总价}=10$`) and all `$$...$$` display math blocks.
 */
function guardNonMathInlineDollars(text: string): string {
  if (!text.includes("$")) return text;

  const lines = text.split("\n");
  let inDisplayDollar = false;

  const outLines = lines.map((line) => {
    // Track multi-line `$$` blocks (with optional blockquote/list prefixes).
    const stripped = line.replace(/^[ \t]*(?:>[ \t]*)+/, "").trim();
    if (stripped === "$$") {
      inDisplayDollar = !inDisplayDollar;
      return line;
    }
    if (inDisplayDollar || !line.includes("$")) return line;

    // Collect single `$` indices outside inline `$$...$$` spans.
    const singleDollars: number[] = [];
    let i = 0;
    while (i < line.length) {
      if (line[i] === "$" && !isEscapedAt(line, i)) {
        if (line[i + 1] === "$") {
          // Skip inline `$$...$$` span if closed on the same line.
          let close = -1;
          for (let j = i + 2; j < line.length - 1; j++) {
            if (line[j] === "$" && line[j + 1] === "$" && !isEscapedAt(line, j)) {
              close = j;
              break;
            }
          }
          if (close >= 0) {
            i = close + 2;
            continue;
          }
          i += 2;
          continue;
        }
        singleDollars.push(i);
      }
      i++;
    }

    if (singleDollars.length === 0) return line;

    const escapeIndices = new Set<number>();
    let idx = 0;
    while (idx < singleDollars.length) {
      const openPos = singleDollars[idx];
      const prevChar = openPos > 0 ? line[openPos - 1] : "";
      const nextChar = openPos + 1 < line.length ? line[openPos + 1] : "";

      const openAllowed =
        nextChar !== "" &&
        !/\s/.test(nextChar) &&
        !/[A-Za-z0-9]/.test(prevChar);

      let matchedCloseIdx = -1;
      if (openAllowed) {
        for (let k = idx + 1; k < singleDollars.length; k++) {
          const closePos = singleDollars[k];
          const afterClose = closePos + 1 < line.length ? line[closePos + 1] : "";
          // Pandoc/GitHub rule: closing `$` cannot be followed by a digit (blocks `$10 ... $20`)
          // or uppercase env var char (blocks `$HOME:$PATH`), while keeping `$n$th` and `$x$s`.
          if (/[0-9A-Z]/.test(afterClose)) continue;
          const inner = line.slice(openPos + 1, closePos);
          if (isValidInlineMathContent(inner)) {
            matchedCloseIdx = k;
            break;
          }
        }
      }

      if (matchedCloseIdx >= 0) {
        idx = matchedCloseIdx + 1;
      } else {
        escapeIndices.add(openPos);
        idx++;
      }
    }

    if (escapeIndices.size === 0) return line;

    let rebuilt = "";
    for (let p = 0; p < line.length; p++) {
      if (escapeIndices.has(p)) rebuilt += "\\";
      rebuilt += line[p];
    }
    return rebuilt;
  });

  return outLines.join("\n");
}

function convertMathInText(text: string): string {
  // Split around inline code spans (`...`, ``...``) so backticks are never touched.
  const parts = text.split(/(`+[^`]*?`+)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part; // inline code span
      // Block math \[ ... \] -> $$ block, preserving blockquote/list container prefixes.
      let res = part.replace(
        /\\\[([\s\S]+?)\\\]/g,
        (_m, inner: string, offset: number, full: string) => {
          const lineStart = full.lastIndexOf("\n", offset - 1) + 1;
          const beforeOnLine = full.slice(lineStart, offset);
          const { prefix, hasTextBefore } = extractContainerContinuationPrefix(beforeOnLine);
          const quoteDepth = (prefix.match(/>/g) ?? []).length;
          const innerLines = inner
            .trim()
            .split("\n")
            .map((l) => (quoteDepth > 0 ? stripLeadingBlockquoteMarkers(l, quoteDepth) : l));
          const lead = hasTextBefore ? `\n${prefix}` : "";
          const body = innerLines.map((l) => `${prefix}${l}`).join("\n");
          const afterPos = offset + _m.length;
          const nextChar = full[afterPos];
          const trail = nextChar === "\n" || nextChar === undefined ? "" : `\n${prefix}`;
          return `${lead}$$\n${body}\n${prefix}$$${trail}`;
        },
      );
      // Inline math \( ... \) -> $...$
      res = res.replace(/\\\((.+?)\\\)/g, (_m, inner: string) => {
        const trimmed = inner.trim();
        if (!trimmed) return _m;
        return `$${trimmed}$`;
      });
      // Guard non-math inline `$` (currencies like `$10 ... $20`, env vars like `$HOME ... $PATH`).
      res = guardNonMathInlineDollars(res);
      return res;
    })
    .join("");
}

const KNOWN_CODE_EXTENSIONS = new Set([
  "go", "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts",
  "py", "rs", "rb", "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "hpp", "cs",
  "sh", "zsh", "bash", "fish", "sql", "json", "jsonc", "jsonl", "ndjson", "yaml", "yml", "toml", "ini", "env",
  "xml", "html", "htm", "css", "scss", "less", "svg", "md", "mdx", "txt", "csv", "tsv", "log",
  "diff", "patch", "proto", "graphql", "gql", "lua", "php", "r", "tex", "conf", "cfg",
  "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "heic", "heif", "tif", "tiff", "pdf",
  "mp4", "webm", "mov", "m4v", "avi", "mkv", "mp3", "wav", "m4a", "ogg", "flac", "aac",
  "zip", "tar", "gz", "tgz", "7z", "rar", "bz2", "xz", "zst",
  "xlsx", "xls", "docx", "doc", "pptx", "ppt", "epub", "rtf",
  "parquet", "db", "sqlite", "sqlite3", "npy", "npz", "pt", "pth", "ckpt", "safetensors", "gguf", "onnx",
  "bin", "wasm", "dmg", "pkg", "apk", "ipa",
]);

const KNOWN_BARE_FILENAMES = new Set([
  "Makefile", "GNUmakefile", "Dockerfile", "AGENTS.md", "CLAUDE.md", "README.md",
  "DESIGN.md", "CHANGELOG.md", "LICENSE", "go.mod", "go.sum", "package.json",
  "tsconfig.json", "vite.config.ts", ".gitignore",
]);

const KNOWN_POSIX_ROOT_DIRS = new Set([
  // macOS / BSD
  "Users", "Applications", "Library", "System", "Volumes", "private",
  // Linux / FHS & Nix
  "home", "root", "tmp", "var", "etc", "opt", "usr",
  "bin", "sbin", "lib", "lib64", "dev", "proc", "sys", "run",
  "mnt", "media", "srv", "boot", "nix",
]);

const EXPLICIT_WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const EXPLICIT_WIN_UNC_RE = /^\\\\[^\\]+\\[^\\]+/;
const EXPLICIT_POSIX_SHELL_NOISE_RE = /["'|;&<>`]|(?:\s(?:&&|\|\||->|=>|=|-{1,2}[A-Za-z])\s?)/;
const EXPLICIT_REGEX_LITERAL_RE = /^\/(?:[^/\s]*[\\^$*+?()[\]{}|][^/\s]*)\/[gimsuvy]*$/;
// HTTP/router syntax markers: query string (`?a=1`), `:param` segment, `{param}` segment, or `*` wildcard segment.
const EXPLICIT_ROUTE_SYNTAX_RE =
  /\?|(?:^|\/)(?::[A-Za-z_][A-Za-z0-9_-]*|\{[^/\s{}]+\}|\*[^/\s]*)(?:\/|$)/;
const EXPLICIT_API_ROOT_RE = /^(?:api|v\d+(?:\.\d+)?)$/i;

function hasKnownFileBasename(base: string): boolean {
  if (KNOWN_BARE_FILENAMES.has(base)) return true;
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return false;
  const ext = base.slice(dotIdx + 1).toLowerCase();
  return KNOWN_CODE_EXTENSIONS.has(ext);
}

export interface CodePathRef {
  raw: string;
  path: string;
  startLine?: number;
  endLine?: number;
  isDir?: boolean;
}

function isExplicitLocalPathText(s: string, fromFileURI: boolean): boolean {
  if (fromFileURI) return true;
  if (s.startsWith("~/") || s.startsWith("~\\")) return true;
  if (EXPLICIT_WIN_DRIVE_RE.test(s) || EXPLICIT_WIN_UNC_RE.test(s)) return true;
  // POSIX absolute path (excluding `//comment`, `/* comment */`, and bare `/`).
  if (s.startsWith("/") && !s.startsWith("//") && !s.startsWith("/*") && s.length > 1) {
    return true;
  }
  return false;
}

/**
 * Detects whether an inline `code` span looks like a clickable workspace or local file reference
 * (e.g. `internal/engine/engine.go:142`, `DESIGN.md`, `/abs/path/My Video.mp4`, `/Users/me/Docs/`).
 */
export function parseCodePathRef(rawText: string): CodePathRef | null {
  const raw = rawText.trim();
  if (!raw || raw.length > 512) return null;
  if (/[\r\n\t]/.test(raw)) return null;
  if (raw.includes("://") && !raw.startsWith("file://")) return null;
  if (raw.startsWith("-") || raw.startsWith("@") || raw.startsWith("$") || raw.startsWith("#")) {
    return null;
  }

  let s = raw;
  let startLine: number | undefined;
  let endLine: number | undefined;
  let fromFileURI = false;

  if (s.startsWith("file://")) {
    fromFileURI = true;
    s = s.slice("file://".length);
  }

  // Extract #L12, #L12-L34, #L12C5, or #L12:5
  const hashIdx = s.indexOf("#");
  if (hashIdx > 0) {
    const frag = s.slice(hashIdx + 1);
    const fm = frag.match(/^L?(\d+)(?:[Cc:]\d+)?(?:-L?(\d+)(?:[Cc:]\d+)?)?$/i);
    if (!fm) return null;
    startLine = Number(fm[1]);
    if (fm[2]) endLine = Number(fm[2]);
    s = s.slice(0, hashIdx);
  }

  // Extract trailing :line, :Lline, :start-end, :Lstart-Lend, or :line:col (without breaking Windows drive letters like C:\foo).
  const colonRange = s.match(/:L?(\d+)(?:[Cc]\d+)?-L?(\d+)(?:[Cc]\d+)?$/i);
  if (colonRange && (colonRange.index ?? 0) > 1) {
    startLine = Number(colonRange[1]);
    endLine = Number(colonRange[2]);
    s = s.slice(0, colonRange.index);
  } else {
    const colonLineCol = s.match(/:L?(\d+):(\d+)$/i);
    if (colonLineCol && (colonLineCol.index ?? 0) > 1) {
      startLine = Number(colonLineCol[1]);
      s = s.slice(0, colonLineCol.index);
    } else {
      const colonLine = s.match(/:L?(\d+)(?:[Cc]\d+)?$/i);
      if (colonLine && (colonLine.index ?? 0) > 1) {
        startLine = Number(colonLine[1]);
        s = s.slice(0, colonLine.index);
      }
    }
  }

  const explicitLocal = isExplicitLocalPathText(s, fromFileURI);
  const trailingSlash = s.endsWith("/") || s.endsWith("\\");
  const trimmedPath = trailingSlash ? s.replace(/[\\/]+$/, "") : s;

  if (!trimmedPath || trimmedPath === "~" || /^[A-Za-z]:$/.test(trimmedPath)) {
    return null;
  }

  if (explicitLocal) {
    if (EXPLICIT_POSIX_SHELL_NOISE_RE.test(s) || EXPLICIT_REGEX_LITERAL_RE.test(s)) {
      return null;
    }
    const base = trimmedPath.split(/[\\/]/).pop() ?? "";
    if (!base || base === "." || base === "..") return null;

    if (!fromFileURI && s.startsWith("/")) {
      if (EXPLICIT_ROUTE_SYNTAX_RE.test(s)) {
        return null;
      }
      const segments = trimmedPath.split("/").filter(Boolean);
      const firstSeg = segments[0] ?? "";
      if (EXPLICIT_API_ROOT_RE.test(firstSeg)) {
        return null;
      }
      if (KNOWN_POSIX_ROOT_DIRS.has(firstSeg)) {
        // Require at least 2 segments unless explicitly marked as a directory (e.g. `/tmp/`),
        // avoiding false positives on bare `/home` or `/tmp`.
        if (!trailingSlash && segments.length < 2) {
          return null;
        }
      } else {
        // Non-standard root (e.g. `/auth/callback`, `/users/profile`, `/repo/a.ts`):
        // require >=2 segments AND strong file evidence (known extension/filename or explicit line ref),
        // preventing HTTP routes and single-segment web root URLs from becoming clickable file chips.
        if (trailingSlash || segments.length < 2) {
          return null;
        }
        const hasLineRef = startLine !== undefined;
        if (!hasKnownFileBasename(base) && !(hasLineRef && !/\s/.test(s))) {
          return null;
        }
      }
    }

    return {
      raw,
      path: s,
      startLine,
      endLine,
      isDir: trailingSlash || undefined,
    };
  }

  // Relative paths & bare workspace filenames: disallow whitespace to avoid matching code expressions.
  if (/\s/.test(raw)) return null;
  // Avoid matching pure numbers / version tags like v2.0.1
  if (/^v?\d+(\.\d+)+$/i.test(trimmedPath)) return null;

  const base = trimmedPath.split(/[\\/]/).pop() ?? trimmedPath;
  const hasSlash = trimmedPath.includes("/") || trimmedPath.includes("\\");

  if (trailingSlash) {
    // Allow clean relative workspace directory references like `internal/server/`.
    if (!/^[A-Za-z0-9._\u4e00-\u9fff/-]+$/.test(s)) return null;
    return { raw, path: s, isDir: true };
  }

  if (KNOWN_BARE_FILENAMES.has(base)) {
    return { raw, path: s, startLine, endLine };
  }

  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) {
    return null;
  }
  const ext = base.slice(dotIdx + 1).toLowerCase();
  if (!KNOWN_CODE_EXTENSIONS.has(ext)) {
    return null;
  }

  if (!hasSlash && base.split(".").length > 3) {
    return null;
  }

  return { raw, path: s, startLine, endLine };
}
