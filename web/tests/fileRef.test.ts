import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import type { Project } from "../src/lib/api.ts";
import {
  basenameOfPath,
  canonicalizeFileRef,
  classifyFileRefMediaKind,
  classifyMarkdownHref,
  getRevealActionLabel,
  isBareFileWithLineRef,
  markdownUrlTransform,
  matchProjectRelativePath,
  normalizeLocalFileHrefForSanitize,
  parseLocalFileRef,
  rehypeNormalizeLocalFileHrefs,
  resolveRelativeFileRef,
} from "../src/lib/fileRef.ts";
import { parseCodePathRef } from "../src/components/markdown/preprocess.ts";

test("markdownUrlTransform preserves file://, Windows paths, relative paths, and safe raster data URIs while blocking XSS", () => {
  assert.equal(
    markdownUrlTransform("file:///Users/alice/repos/clowder-ai/DESIGN.md#L35-L37", "href"),
    "file:///Users/alice/repos/clowder-ai/DESIGN.md#L35-L37",
  );
  assert.equal(
    markdownUrlTransform("file:///C:/Users/alice/repo/DESIGN.md#L10-L20", "href"),
    "file:///C:/Users/alice/repo/DESIGN.md#L10-L20",
  );
  assert.equal(
    markdownUrlTransform("C:\\Users\\alice\\repo\\shot.png", "src"),
    "C:\\Users\\alice\\repo\\shot.png",
  );
  assert.equal(
    markdownUrlTransform("\\\\fileserver\\share\\doc.pdf", "href"),
    "\\\\fileserver\\share\\doc.pdf",
  );
  assert.equal(markdownUrlTransform("DESIGN.md", "href"), "DESIGN.md");
  assert.equal(markdownUrlTransform("DESIGN.md:10", "href"), "DESIGN.md:10");
  assert.equal(markdownUrlTransform("LeadRoster.tsx:457", "href"), "LeadRoster.tsx:457");
  assert.equal(markdownUrlTransform("LeadRoster.tsx:L457-L460", "href"), "LeadRoster.tsx:L457-L460");
  assert.equal(markdownUrlTransform("./assets/chart.png", "src"), "./assets/chart.png");
  assert.equal(markdownUrlTransform("https://example.com/a", "href"), "https://example.com/a");
  assert.equal(
    markdownUrlTransform("data:image/png;base64,iVBORw0KGgo=", "src"),
    "data:image/png;base64,iVBORw0KGgo=",
  );

  // Dangerous schemes must be stripped to empty string.
  assert.equal(markdownUrlTransform("javascript:alert(1)", "href"), "");
  assert.equal(markdownUrlTransform("javascript:123", "href"), "");
  assert.equal(markdownUrlTransform("vbscript:msgbox(1)", "href"), "");
  assert.equal(markdownUrlTransform("data:text/html,<script>alert(1)</script>", "href"), "");
  assert.equal(markdownUrlTransform("data:image/svg+xml;base64,PHN2Zz4=", "src"), "");
  assert.equal(markdownUrlTransform("data:image/png;base64,iVBORw0KGgo=", "href"), "");
});

test("classifyMarkdownHref distinguishes local files, anchors, and external URLs", () => {
  assert.deepEqual(
    classifyMarkdownHref("file:///Users/alice/repo/DESIGN.md#L35-L37"),
    { kind: "file", fileRef: "file:///Users/alice/repo/DESIGN.md#L35-L37" },
  );
  assert.deepEqual(
    classifyMarkdownHref("/Users/alice/repo/AGENTS.md"),
    { kind: "file", fileRef: "/Users/alice/repo/AGENTS.md" },
  );
  assert.deepEqual(
    classifyMarkdownHref("C:\\Users\\alice\\repo\\shot.png"),
    { kind: "file", fileRef: "C:\\Users\\alice\\repo\\shot.png" },
  );
  assert.deepEqual(
    classifyMarkdownHref("DESIGN.md"),
    { kind: "file", fileRef: "DESIGN.md" },
  );
  assert.deepEqual(
    classifyMarkdownHref("LeadRoster.tsx:457"),
    { kind: "file", fileRef: "LeadRoster.tsx:457" },
  );
  assert.deepEqual(
    classifyMarkdownHref("DESIGN.md:10-20"),
    { kind: "file", fileRef: "DESIGN.md:10-20" },
  );
  assert.deepEqual(
    classifyMarkdownHref("./internal/server/visuals.go#L10-L20"),
    { kind: "file", fileRef: "./internal/server/visuals.go#L10-L20" },
  );
  assert.deepEqual(classifyMarkdownHref("#section-1"), { kind: "anchor" });
  assert.deepEqual(classifyMarkdownHref("https://github.com/org/repo"), { kind: "external" });
  assert.deepEqual(classifyMarkdownHref("mailto:hi@example.com"), { kind: "external" });
  assert.deepEqual(classifyMarkdownHref("obsidian://open?vault=notes"), { kind: "external" });
});

test("normalizeLocalFileHrefForSanitize preserves bare file:line and Windows paths without weakening XSS filtering", () => {
  assert.equal(isBareFileWithLineRef("LeadRoster.tsx:457"), true);
  assert.equal(isBareFileWithLineRef("LeadRoster.tsx:L457-L460"), true);
  assert.equal(isBareFileWithLineRef("LeadRoster.tsx:457:12"), true);
  assert.equal(isBareFileWithLineRef("javascript:alert(1)"), false);
  assert.equal(isBareFileWithLineRef("javascript:457"), false);
  assert.equal(isBareFileWithLineRef("obsidian://open:12"), false);

  assert.equal(normalizeLocalFileHrefForSanitize("LeadRoster.tsx:457"), "./LeadRoster.tsx:457");
  assert.equal(normalizeLocalFileHrefForSanitize("DESIGN.md:10-20"), "./DESIGN.md:10-20");
  assert.equal(
    normalizeLocalFileHrefForSanitize("C:\\Users\\alice\\My Docs\\LeadRoster.tsx#L457"),
    "file:///C:/Users/alice/My%20Docs/LeadRoster.tsx#L457",
  );
  assert.equal(
    normalizeLocalFileHrefForSanitize("\\\\server\\share\\my file.md#L12"),
    "file://server/share/my%20file.md#L12",
  );
  assert.equal(normalizeLocalFileHrefForSanitize("javascript:alert(1)"), "javascript:alert(1)");
  assert.equal(normalizeLocalFileHrefForSanitize("https://example.com:8080"), "https://example.com:8080");

  const lColon = parseLocalFileRef("web/src/components/LeadRoster.tsx:L457-L460");
  assert.equal(lColon.path, "web/src/components/LeadRoster.tsx");
  assert.equal(lColon.startLine, 457);
  assert.equal(lColon.endLine, 460);

  const hashCol = parseLocalFileRef("file:///Users/alice/repo/LeadRoster.tsx#L457C12");
  assert.equal(hashCol.path, "/Users/alice/repo/LeadRoster.tsx");
  assert.equal(hashCol.startLine, 457);
  assert.equal(hashCol.endLine, undefined);

  const hashColRange = parseLocalFileRef("LeadRoster.tsx#L457C1-L460C20");
  assert.equal(hashColRange.path, "LeadRoster.tsx");
  assert.equal(hashColRange.startLine, 457);
  assert.equal(hashColRange.endLine, 460);

  const codeLRef = parseCodePathRef("LeadRoster.tsx:L457");
  assert.ok(codeLRef);
  assert.equal(codeLRef.path, "LeadRoster.tsx");
  assert.equal(codeLRef.startLine, 457);

  const codeHashColRef = parseCodePathRef("web/src/components/LeadRoster.tsx#L457C12");
  assert.ok(codeHashColRef);
  assert.equal(codeHashColRef.path, "web/src/components/LeadRoster.tsx");
  assert.equal(codeHashColRef.startLine, 457);
});

test("parseLocalFileRef and canonicalizeFileRef deduplicate POSIX & Windows refs cleanly", () => {
  const posixProjects: Project[] = [
    { id: "p1", name: "clowder-ai", path: "/Users/alice/repos/clowder-ai", createdAt: "" },
  ];
  const fromURI = canonicalizeFileRef(
    "file:///Users/alice/repos/clowder-ai/DESIGN.md#L35-L37",
    posixProjects,
  );
  const fromAbs = canonicalizeFileRef("/Users/alice/repos/clowder-ai/DESIGN.md", posixProjects);
  const fromRel = canonicalizeFileRef("DESIGN.md", posixProjects);
  assert.equal(fromURI, "/Users/alice/repos/clowder-ai/DESIGN.md");
  assert.equal(fromAbs, fromURI);
  assert.equal(fromRel, fromURI);

  const decoded = parseLocalFileRef("file:///Users/alice/Obsidian%E7%AC%94%E8%AE%B0/my%20doc.md#L12-L18");
  assert.equal(decoded.path, "/Users/alice/Obsidian笔记/my doc.md");
  assert.equal(decoded.basename, "my doc.md");
  assert.equal(decoded.startLine, 12);
  assert.equal(decoded.endLine, 18);
  assert.equal(decoded.displayPath, "/Users/alice/Obsidian笔记/my doc.md:12-18");

  const winProjects: Project[] = [
    { id: "p2", name: "clowder-ai", path: "C:\\Users\\alice\\clowder-ai", createdAt: "" },
  ];
  const winFromURI = canonicalizeFileRef(
    "file:///C:/Users/alice/clowder-ai/DESIGN.md#L5",
    winProjects,
  );
  const winFromAbs = canonicalizeFileRef("C:\\Users\\alice\\clowder-ai\\DESIGN.md", winProjects);
  const winFromRel = canonicalizeFileRef("DESIGN.md", winProjects);
  assert.equal(winFromURI, "C:/Users/alice/clowder-ai/DESIGN.md");
  assert.equal(winFromAbs, winFromURI);
  assert.equal(winFromRel, winFromURI);

  const winMatched = matchProjectRelativePath("file:///C:/Users/alice/clowder-ai/web/src/App.tsx", winProjects);
  assert.ok(winMatched);
  assert.equal(winMatched.relPath, "web/src/App.tsx");
  assert.equal(winMatched.absPath, "C:\\Users\\alice\\clowder-ai\\web\\src\\App.tsx");

  assert.equal(basenameOfPath("C:\\Users\\alice\\shot.png"), "shot.png");
});

test("media kind, OS file manager labels, and Windows inline code refs", () => {
  assert.equal(classifyFileRefMediaKind("file:///tmp/chart.png"), "image");
  assert.equal(classifyFileRefMediaKind("docs/report.pdf"), "pdf");
  assert.equal(classifyFileRefMediaKind("demo.mp4"), "video");
  assert.equal(classifyFileRefMediaKind("voice.m4a"), "audio");
  assert.equal(classifyFileRefMediaKind("internal/server/"), "dir");

  assert.equal(getRevealActionLabel("darwin"), "在 Finder 中显示");
  assert.equal(getRevealActionLabel("windows"), "在文件资源管理器中显示");
  assert.equal(getRevealActionLabel("linux"), "在文件管理器中显示");

  const winCodeRef = parseCodePathRef("C:\\Users\\alice\\repo\\main.go:42:7");
  assert.ok(winCodeRef);
  assert.equal(winCodeRef.path, "C:\\Users\\alice\\repo\\main.go");
  assert.equal(winCodeRef.startLine, 42);

  const relWinRef = parseCodePathRef("internal\\engine\\engine.go:100-120");
  assert.ok(relWinRef);
  assert.equal(relWinRef.path, "internal\\engine\\engine.go");
  assert.equal(relWinRef.startLine, 100);
  assert.equal(relWinRef.endLine, 120);

  // Explicit local paths with spaces, directories, and arbitrary data/ML extensions
  const spacePosix = parseCodePathRef("/Users/alice/My Docs/Screen Recording 2026.mov");
  assert.ok(spacePosix);
  assert.equal(spacePosix.path, "/Users/alice/My Docs/Screen Recording 2026.mov");

  const dirPosix = parseCodePathRef("/Users/alice/Obsidian笔记/AI 记忆/");
  assert.ok(dirPosix);
  assert.equal(dirPosix.isDir, true);

  const mlExt = parseCodePathRef("data/checkpoints/model.safetensors");
  assert.ok(mlExt);
  assert.equal(mlExt.path, "data/checkpoints/model.safetensors");

  const homePath = parseCodePathRef("~/Downloads/train set.parquet");
  assert.ok(homePath);
  assert.equal(homePath.path, "~/Downloads/train set.parquet");

  // Reject code/regex/shell noise and single-segment route paths
  assert.equal(parseCodePathRef("const x = 1"), null);
  assert.equal(parseCodePathRef("// a comment"), null);
  assert.equal(parseCodePathRef("/* block comment */"), null);
  assert.equal(parseCodePathRef("/^[a-z]+$/i"), null);
  assert.equal(parseCodePathRef("/api"), null);
  assert.equal(parseCodePathRef(`/bin/sh -c "echo hi"`), null);
  assert.equal(parseCodePathRef("v2.0.1"), null);
});

test("ReactMarkdown + rehypeNormalizeLocalFileHrefs + rehypeSanitize preserves file:line and Windows links while blocking XSS", () => {
  const schema = {
    ...defaultSchema,
    protocols: {
      ...defaultSchema.protocols,
      href: ["http", "https", "mailto", "file"],
      src: ["http", "https", "file", "data"],
    },
  };

  const renderHref = (md: string) => {
    let seenHref: string | undefined;
    renderToStaticMarkup(
      React.createElement(
        ReactMarkdown,
        {
          remarkPlugins: [remarkGfm],
          rehypePlugins: [rehypeRaw, rehypeNormalizeLocalFileHrefs, [rehypeSanitize, schema]],
          urlTransform: markdownUrlTransform,
          components: {
            a({ href, children }) {
              seenHref = href;
              return React.createElement("a", { href }, children);
            },
          },
        },
        md,
      ),
    );
    return seenHref;
  };

  const bareRef = renderHref("[LeadRoster.tsx:457](LeadRoster.tsx:457)");
  assert.equal(bareRef, "./LeadRoster.tsx:457");
  assert.deepEqual(classifyMarkdownHref(bareRef), {
    kind: "file",
    fileRef: "./LeadRoster.tsx:457",
  });

  const mdLineRef = renderHref("[DESIGN.md](DESIGN.md:10-20)");
  assert.equal(mdLineRef, "./DESIGN.md:10-20");
  assert.deepEqual(classifyMarkdownHref(mdLineRef), {
    kind: "file",
    fileRef: "./DESIGN.md:10-20",
  });

  const winRef = renderHref("[LeadRoster](C:\\Users\\alice\\repo\\LeadRoster.tsx:457)");
  assert.equal(winRef, "file:///C:/Users/alice/repo/LeadRoster.tsx:457");
  assert.deepEqual(classifyMarkdownHref(winRef), {
    kind: "file",
    fileRef: "file:///C:/Users/alice/repo/LeadRoster.tsx:457",
  });

  const fileUriRef = renderHref("[LeadRoster](file:///Users/alice/repo/LeadRoster.tsx#L457-L460)");
  assert.equal(fileUriRef, "file:///Users/alice/repo/LeadRoster.tsx#L457-L460");

  // Dangerous schemes remain stripped by sanitize + urlTransform.
  assert.equal(renderHref("[xss](javascript:alert(1))"), undefined);
  assert.equal(renderHref("[xss2](javascript:457)"), undefined);
});

test("resolveRelativeFileRef resolves relative links/images against external and workspace base directories", () => {
  const base = "/Users/alice/Obsidian笔记/Project";
  assert.equal(resolveRelativeFileRef("./arch.md#L10-L20", base), "/Users/alice/Obsidian笔记/Project/arch.md:10-20");
  assert.equal(resolveRelativeFileRef("../INDEX.md", base), "/Users/alice/Obsidian笔记/INDEX.md");
  assert.equal(resolveRelativeFileRef("images/flow.png", base), "/Users/alice/Obsidian笔记/Project/images/flow.png");
  assert.equal(resolveRelativeFileRef("my%20note.md:5", base), "/Users/alice/Obsidian笔记/Project/my note.md:5");
  assert.equal(resolveRelativeFileRef("sub/", base), "/Users/alice/Obsidian笔记/Project/sub/");

  // Already-absolute references remain untouched.
  assert.equal(resolveRelativeFileRef("/tmp/abs.md", base), "/tmp/abs.md");
  assert.equal(resolveRelativeFileRef("~/other.md", base), "~/other.md");
  assert.equal(resolveRelativeFileRef("file:///tmp/a.md#L3", base), "file:///tmp/a.md#L3");

  // Windows & tilde base directories preserve separator & root prefix.
  assert.equal(
    resolveRelativeFileRef("../other.md:5", "C:\\Users\\alice\\Notes\\Sub"),
    "C:\\Users\\alice\\Notes\\other.md:5",
  );
  assert.equal(
    resolveRelativeFileRef("./pic.png", "~/Obsidian/Proj"),
    "~/Obsidian/Proj/pic.png",
  );
});
