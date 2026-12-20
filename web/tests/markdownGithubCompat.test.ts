import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  decodeAnchorTargetId,
  githubHeadingSlug,
  isMediaOnlyHastElement,
  rehypeGithubHeadingSlugs,
  resolveImageSrcSet,
  type HastLikeNode,
} from "../src/components/markdown/githubCompat.ts";
import { rehypeNormalizeLocalFileHrefs } from "../src/lib/fileRef.ts";

test("githubHeadingSlug matches GitHub slug rules for CJK, punctuation, and ASCII", () => {
  assert.equal(githubHeadingSlug("核心功能"), "核心功能");
  assert.equal(githubHeadingSlug("多账号、自动化与远程掌控"), "多账号自动化与远程掌控");
  assert.equal(githubHeadingSlug("猫咖 · Clowder"), "猫咖--clowder");
  assert.equal(githubHeadingSlug("Quick Start (v2.0)!"), "quick-start-v20");
  assert.equal(githubHeadingSlug("API_v1 & CLI-Tools"), "api_v1--cli-tools");
});

test("rehypeGithubHeadingSlugs assigns unique GitHub slugs and preserves explicit IDs", () => {
  const tree: HastLikeNode = {
    type: "root",
    children: [
      {
        type: "element",
        tagName: "h2",
        properties: {},
        children: [{ type: "text", value: "核心功能" }],
      },
      {
        type: "element",
        tagName: "h2",
        properties: {},
        children: [{ type: "text", value: "核心功能" }],
      },
      {
        type: "element",
        tagName: "h2",
        properties: { id: "footnote-label" },
        children: [{ type: "text", value: "Footnotes" }],
      },
      {
        type: "element",
        tagName: "h3",
        properties: {},
        children: [
          { type: "text", value: "多账号、" },
          { type: "element", tagName: "code", properties: {}, children: [{ type: "text", value: "CLI" }] },
        ],
      },
    ],
  };

  rehypeGithubHeadingSlugs()(tree);

  assert.equal(tree.children?.[0].properties?.id, "核心功能");
  assert.equal(tree.children?.[1].properties?.id, "核心功能-1");
  assert.equal(tree.children?.[2].properties?.id, "footnote-label");
  assert.equal(tree.children?.[3].properties?.id, "多账号cli");
});

test("isMediaOnlyHastElement distinguishes badge links from text/mixed links", () => {
  assert.equal(
    isMediaOnlyHastElement({
      type: "element",
      tagName: "a",
      children: [{ type: "element", tagName: "img", properties: { src: "badge.svg" } }],
    }),
    true,
  );
  assert.equal(
    isMediaOnlyHastElement({
      type: "element",
      tagName: "a",
      children: [
        { type: "text", value: "  \n" },
        { type: "element", tagName: "picture", children: [] },
        { type: "text", value: " " },
      ],
    }),
    true,
  );
  assert.equal(
    isMediaOnlyHastElement({
      type: "element",
      tagName: "a",
      children: [{ type: "text", value: "LICENSE" }],
    }),
    false,
  );
  assert.equal(
    isMediaOnlyHastElement({
      type: "element",
      tagName: "a",
      children: [
        { type: "element", tagName: "img", properties: { src: "icon.png" } },
        { type: "text", value: " Read docs" },
      ],
    }),
    false,
  );
});

test("resolveImageSrcSet resolves local relative paths, preserves descriptors & CDN commas, and skips relay tunnel paths", () => {
  assert.equal(
    resolveImageSrcSet("assets/dark.png", "topic-1", "docs"),
    "/api/v1/topics/topic-1/file?path=docs%2Fassets%2Fdark.png&raw=1",
  );
  assert.equal(
    resolveImageSrcSet("a.png 1x, b.png 2x", "topic-1", "docs"),
    "/api/v1/topics/topic-1/file?path=docs%2Fa.png&raw=1 1x, /api/v1/topics/topic-1/file?path=docs%2Fb.png&raw=1 2x",
  );
  assert.equal(
    resolveImageSrcSet("https://res.cloudinary.com/demo/image/upload/w_300,h_200/sample.jpg 2x"),
    "https://res.cloudinary.com/demo/image/upload/w_300,h_200/sample.jpg 2x",
  );
  assert.equal(
    resolveImageSrcSet("assets/dark.png", "topic-1", "docs", true),
    undefined,
  );
  assert.equal(
    resolveImageSrcSet("https://example.com/dark.png", "topic-1", "docs", true),
    "https://example.com/dark.png",
  );
});

test("rehypeNormalizeLocalFileHrefs normalizes Windows drive paths inside <source srcset>", () => {
  const tree: HastLikeNode = {
    type: "root",
    children: [
      {
        type: "element",
        tagName: "source",
        properties: {
          srcSet: "C:\\Users\\alice\\dark.png 2x",
        },
      },
    ],
  };
  rehypeNormalizeLocalFileHrefs()(tree);
  assert.equal(tree.children?.[0].properties?.srcSet, "file:///C:/Users/alice/dark.png 2x");
});

test("decodeAnchorTargetId decodes percent-encoded CJK anchors safely", () => {
  assert.equal(decodeAnchorTargetId("#%E6%A0%B8%E5%BF%83%E5%8A%9F%E8%83%BD"), "核心功能");
  assert.equal(decodeAnchorTargetId("#user-content-fn-1"), "user-content-fn-1");
  assert.equal(decodeAnchorTargetId("#%E0%A4%A"), "%E0%A4%A");
  assert.equal(decodeAnchorTargetId("https://example.com/#foo"), "");
});

test("MarkdownContent and markdown.css preserve GitHub HTML layout primitives", () => {
  const mdxPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    "../src/components/markdown/MarkdownContent.tsx",
  );
  const cssPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    "../src/styles/markdown.css",
  );
  const mdx = fs.readFileSync(mdxPath, "utf8");
  const css = fs.readFileSync(cssPath, "utf8");

  assert.match(mdx, /clobberPrefix:\s*""/, "sanitizeSchema should disable double clobberPrefix");
  assert.match(mdx, /p\(\{\s*node:\s*_node,\s*children,\s*\.\.\.rest\s*\}\)/, "p component must forward HTML attributes like align");
  assert.match(mdx, /width,\s*height,\s*className,\s*\.\.\.rest/, "img component must forward width/height attributes");
  assert.match(mdx, /rehypeGithubHeadingSlugs/, "rehype pipeline must attach GitHub heading slugs");
  assert.match(css, /\.md-img\s*\{[^}]*display:\s*inline-block;/s, ".md-img must default to inline-block for badge rows and centered paragraphs");
  assert.match(css, /\.md-root\s+\[align="center"\]/, "markdown.css must support HTML align=center");
  assert.match(css, /\.md-root\s+\.sr-only\s*\{/, "markdown.css must define .sr-only for GFM footnotes heading");
});
