import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { formatFileChipLabel } from "../src/lib/composerHighlight.ts";

test("formatFileChipLabel extracts basename for both POSIX and Windows paths", () => {
  assert.equal(
    formatFileChipLabel({
      raw: "`internal/server/server.go:42`",
      path: "internal/server/server.go",
      startLine: 42,
    }),
    "server.go:42",
  );
  assert.equal(
    formatFileChipLabel({
      raw: "`C:\\Users\\CPCli\\repo\\src\\App.tsx:10-20`",
      path: "C:\\Users\\CPCli\\repo\\src\\App.tsx",
      startLine: 10,
      endLine: 20,
    }),
    "App.tsx:10-20",
  );
});

test("UI components never hardcode bare macOS command symbol without cross-platform fallback", () => {
  const srcRoot = path.resolve(import.meta.dirname, "..", "src");
  const violations: string[] = [];

  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) {
        continue;
      }
      const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (line.includes("⌘") && !line.includes("Ctrl+") && !line.includes("isMac")) {
          violations.push(`${path.relative(srcRoot, full)}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
  }

  walk(srcRoot);
  assert.deepEqual(
    violations,
    [],
    `Found hardcoded macOS '⌘' without cross-platform Ctrl+ fallback:\n${violations.join("\n")}`,
  );
});

test("UI components never hardcode bare macOS '访达' without cross-platform fallback", () => {
  const srcRoot = path.resolve(import.meta.dirname, "..", "src");
  const violations: string[] = [];

  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) {
        continue;
      }
      const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (line.includes("访达") && !line.includes("isMac") && !line.includes("darwin")) {
          violations.push(`${path.relative(srcRoot, full)}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
  }

  walk(srcRoot);
  assert.deepEqual(
    violations,
    [],
    `Found hardcoded macOS '访达' without cross-platform fallback:\n${violations.join("\n")}`,
  );
});

function unwrapParens(node: ts.Expression): ts.Expression {
  let cur = node;
  while (ts.isParenthesizedExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function containsImportMetaUrl(node: ts.Node): boolean {
  if (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === "url" &&
    ts.isMetaProperty(node.expression) &&
    node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    node.expression.name.text === "meta"
  ) {
    return true;
  }
  let found = false;
  ts.forEachChild(node, (child) => {
    if (!found && containsImportMetaUrl(child)) {
      found = true;
    }
  });
  return found;
}

function isImportMetaUrlNewExpression(node: ts.Expression): boolean {
  const expr = unwrapParens(node);
  if (!ts.isNewExpression(expr)) return false;
  if (!ts.isIdentifier(expr.expression) || expr.expression.text !== "URL") return false;
  return Boolean(expr.arguments?.some((arg) => containsImportMetaUrl(arg)));
}

export function findImportMetaUrlPathnameViolations(filePath: string, sourceText: string): string[] {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  const trackedUrlVars = new Set<string>();

  function collectVars(node: ts.Node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isImportMetaUrlNewExpression(node.initializer)
    ) {
      trackedUrlVars.add(node.name.text);
    }
    ts.forEachChild(node, collectVars);
  }

  function visit(node: ts.Node) {
    let target: ts.Expression | null = null;
    if (ts.isPropertyAccessExpression(node) && node.name.text === "pathname") {
      target = node.expression;
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "pathname"
    ) {
      target = node.expression;
    }

    if (target) {
      const unwrapped = unwrapParens(target);
      const isDirect = isImportMetaUrlNewExpression(unwrapped);
      const isTrackedVar = ts.isIdentifier(unwrapped) && trackedUrlVars.has(unwrapped.text);
      if (isDirect || isTrackedVar) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        violations.push(
          `${filePath}:${line + 1}: avoid .pathname on URL constructed from import.meta.url (returns '/D:/...' on Windows); use fileURLToPath(import.meta.url), import.meta.dirname, or pass the URL directly to fs`,
        );
      }
    }

    ts.forEachChild(node, visit);
  }

  collectVars(sf);
  visit(sf);
  return violations;
}

test("web/tests and scripts forbid .pathname on URL constructed from import.meta.url", () => {
  const badSample = [
    'import path from "node:path";',
    "const a = path.dirname(new URL(import.meta.url).pathname);",
    "const b = path.dirname(new URL('../src/App.tsx', import.meta.url).pathname);",
    "const c = path.dirname(\n  new URL(\n    '../src/App.tsx',\n    import.meta.url,\n  ).pathname,\n);",
    "const fileUrl = new URL('../src/App.tsx', import.meta.url);",
    "const d = fileUrl.pathname;",
    'const e = fileUrl["pathname"];',
    "void [a, b, c, d, e];",
  ].join("\n");
  assert.equal(findImportMetaUrlPathnameViolations("Bad.ts", badSample).length, 5);

  const okSample = [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";',
    "const a = path.dirname(fileURLToPath(import.meta.url));",
    "const b = path.resolve(import.meta.dirname, '../src');",
    "const c = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');",
    'const reqUrl = new URL("http://127.0.0.1/api/v1/health");',
    "const d = reqUrl.pathname;",
    "void [a, b, c, d];",
  ].join("\n");
  assert.deepEqual(findImportMetaUrlPathnameViolations("Good.ts", okSample), []);

  const repoRoot = path.resolve(import.meta.dirname, "..", "..");
  const scanRoots = [path.join(repoRoot, "web", "tests"), path.join(repoRoot, "scripts")];
  const violations: string[] = [];

  function walk(dir: string) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist") continue;
        walk(full);
        continue;
      }
      if (!/\.(?:[mc]?[jt]s|tsx|jsx)$/.test(entry.name)) {
        continue;
      }
      const rel = path.relative(repoRoot, full).replaceAll("\\", "/");
      const source = fs.readFileSync(full, "utf8");
      violations.push(...findImportMetaUrlPathnameViolations(rel, source));
    }
  }

  for (const root of scanRoots) {
    walk(root);
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});
