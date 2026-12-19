import assert from "node:assert/strict";
import test from "node:test";
import {
  hasInteractiveMenuCue,
  missingLoginCLI,
  shouldAutoExpandLoginOutput,
  terminalLoginCommandForAdapter,
} from "../src/lib/loginFlowView.ts";

test("hasInteractiveMenuCue detects real Devin TUI login menu output", () => {
  const realMenu = [
    "How would you like to log in?",
    " ❭ 1 Log in with browser",
    "   2 Paste a token manually",
    "   3 Log in with Windsurf for Enterprise",
    " ↑↓ select · ↵ confirm · esc cancel",
  ].join("\n");
  assert.equal(hasInteractiveMenuCue(realMenu), true);
  assert.equal(hasInteractiveMenuCue("Opening browser for authorization..."), false);
  assert.equal(hasInteractiveMenuCue(""), false);
});

test("shouldAutoExpandLoginOutput matches stalled, menu, browserLaunched, and failed states", () => {
  assert.equal(shouldAutoExpandLoginOutput(null, true), false);

  // Normal waiting without stall or menu stays collapsed.
  assert.equal(
    shouldAutoExpandLoginOutput({ status: "waiting", output: "Starting Devin..." }, false),
    false,
  );

  // Waiting past stall grace period with no URL/browser signal auto-expands.
  assert.equal(
    shouldAutoExpandLoginOutput({ status: "waiting", output: "Starting Devin..." }, true),
    true,
  );

  // Interactive menu cue expands immediately even before stall timer expires.
  assert.equal(
    shouldAutoExpandLoginOutput(
      { status: "waiting", output: "How would you like to log in?\n↑↓ select · ↵ confirm" },
      false,
    ),
    true,
  );

  // Once authUrl or browserLaunched is known, stay collapsed during normal wait.
  assert.equal(
    shouldAutoExpandLoginOutput(
      { status: "waiting", authUrl: "https://app.devin.ai/auth", output: "Starting..." },
      true,
    ),
    false,
  );
  assert.equal(
    shouldAutoExpandLoginOutput(
      { status: "waiting", browserLaunched: true, output: "Starting..." },
      true,
    ),
    false,
  );

  // Failed state always expands when output is present.
  assert.equal(
    shouldAutoExpandLoginOutput({ status: "failed", output: "Error: token exchange failed" }, false),
    true,
  );
});

test("terminalLoginCommandForAdapter returns expected fallback commands", () => {
  assert.equal(terminalLoginCommandForAdapter("devin"), "devin auth login");
  assert.equal(terminalLoginCommandForAdapter("claude"), "claude auth login");
  assert.equal(terminalLoginCommandForAdapter("codex"), "codex login");
  assert.equal(terminalLoginCommandForAdapter("antigravity"), "agy login");
  assert.equal(terminalLoginCommandForAdapter("custom", "mycli"), "mycli login");
});

test("official sign-in routes missing CLIs to their install target only", () => {
  for (const id of ["devin", "codex"]) {
    const missing = { id, installed: false };
    assert.equal(missingLoginCLI("oauth", missing), id);
    assert.equal(missingLoginCLI("oauth", { id, installed: true }), undefined);
    assert.equal(missingLoginCLI("token", missing), undefined);
    assert.equal(missingLoginCLI("import", missing), undefined);
  }
});
