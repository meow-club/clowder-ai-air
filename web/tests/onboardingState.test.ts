import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, DetectedHarness } from "../src/lib/api.ts";
import {
  canLaunchHarnessLogin,
  classifyOnboardingState,
  isHarnessReadyForAutoAdd,
} from "../src/lib/onboardingState.ts";

function makeAgent(overrides: Partial<Agent>): Agent {
  return {
    id: overrides.id ?? "a1",
    name: overrides.name ?? "Agent",
    displayName: overrides.displayName ?? "Agent",
    avatar: "",
    color: "#2383e2",
    adapter: overrides.adapter ?? "claude",
    model: "",
    aliases: [],
    available: overrides.available ?? true,
    runtimeUnavailable: overrides.runtimeUnavailable ?? false,
    runtimeUnavailableReason: overrides.runtimeUnavailableReason ?? "",
    accountId: overrides.accountId ?? "",
  };
}

function makeHarness(overrides: Partial<DetectedHarness>): DetectedHarness {
  return {
    id: overrides.id ?? "claude",
    label: overrides.label ?? "Claude Code",
    binary: overrides.binary ?? "claude",
    color: "#d97757",
    installed: overrides.installed ?? false,
    version: overrides.version ?? "",
    minVersion: overrides.minVersion,
    compatStatus: overrides.compatStatus,
    compatReason: overrides.compatReason,
    authStatus: overrides.authStatus ?? "unknown",
    authDetail: overrides.authDetail ?? "",
    canLogin: overrides.canLogin,
    models: [],
    modelOptions: [],
    defaultModel: "",
    defaultModelLabel: "",
    defaultEffortLevels: [],
    defaultEffort: "",
  } as DetectedHarness;
}

test("classifyOnboardingState: returns no_cli when nothing installed or added", () => {
  const res = classifyOnboardingState([], [makeHarness({ id: "claude", installed: false })]);
  assert.equal(res.state, "no_cli");
  assert.equal(res.readyUnaddedHarnesses.length, 0);
  assert.equal(res.unauthInstalledHarnesses.length, 0);
});

test("classifyOnboardingState: returns installed_unauth when installed CLIs are logged_out", () => {
  const res = classifyOnboardingState(
    [],
    [
      makeHarness({ id: "claude", installed: true, authStatus: "logged_out" }),
      makeHarness({ id: "codex", installed: false }),
    ],
  );
  assert.equal(res.state, "installed_unauth");
  assert.deepEqual(res.unauthInstalledHarnesses.map((h) => h.id), ["claude"]);
});

test("classifyOnboardingState: returns ready_no_members and excludes unknown auth, unknown compat, and outdated CLIs", () => {
  const res = classifyOnboardingState(
    [],
    [
      makeHarness({ id: "codex", installed: true, authStatus: "unknown" }),
      makeHarness({ id: "deepseek", installed: true, authStatus: "logged_out" }),
      makeHarness({ id: "claude", installed: true, authStatus: "logged_in", compatStatus: "compatible" }),
      makeHarness({ id: "pi", installed: true, authStatus: "unknown" }),
      makeHarness({ id: "gemini", installed: true, authStatus: "logged_in" }),
      makeHarness({ id: "kimi", installed: true, authStatus: "logged_in", compatStatus: "outdated" }),
    ],
  );
  assert.equal(res.state, "ready_no_members");
  assert.deepEqual(
    res.readyUnaddedHarnesses.map((h) => h.id),
    ["claude"],
  );
  assert.deepEqual(res.outdatedInstalledHarnesses.map((h) => h.id), ["kimi"]);
  assert.deepEqual(res.unauthInstalledHarnesses.map((h) => h.id), ["deepseek"]);
  assert.deepEqual(res.unknownInstalledHarnesses.map((h) => h.id), ["codex", "pi", "gemini"]);
});

test("classifyOnboardingState: returns detect_unknown when installed CLIs are unconfirmed", () => {
  const res = classifyOnboardingState(
    [],
    [
      makeHarness({ id: "codex", installed: true, authStatus: "unknown", compatStatus: "unknown" }),
      makeHarness({ id: "gemini", installed: true, authStatus: "logged_in", compatStatus: "unknown" }),
    ],
  );
  assert.equal(res.state, "detect_unknown");
  assert.equal(res.unknownInstalledHarnesses.length, 2);
  assert.equal(isHarnessReadyForAutoAdd(makeHarness({ id: "codex", installed: true, authStatus: "logged_in", compatStatus: "unknown" })), false);
  assert.equal(isHarnessReadyForAutoAdd(makeHarness({ id: "codex", installed: true, authStatus: "logged_in", compatStatus: "compatible" })), true);
});

test("classifyOnboardingState: returns installed_outdated when installed CLIs are outdated/incompatible", () => {
  const res = classifyOnboardingState(
    [],
    [
      makeHarness({ id: "claude", installed: true, authStatus: "unknown", compatStatus: "outdated", version: "v1.0.0", minVersion: "2.1.41" }),
      makeHarness({ id: "codex", installed: true, authStatus: "logged_out", compatStatus: "incompatible" }),
      makeHarness({ id: "gemini", installed: true, authStatus: "logged_out" }),
    ],
  );
  assert.equal(res.state, "installed_outdated");
  assert.deepEqual(res.outdatedInstalledHarnesses.map((h) => h.id), ["claude", "codex"]);
  assert.deepEqual(res.unauthInstalledHarnesses.map((h) => h.id), ["gemini"]);
});

test("classifyOnboardingState: returns members_unavailable when all existing members are unready", () => {
  const res = classifyOnboardingState(
    [makeAgent({ id: "claude", adapter: "claude", runtimeUnavailable: true, runtimeUnavailableReason: "logged out" })],
    [makeHarness({ id: "claude", installed: true, authStatus: "logged_out" })],
  );
  assert.equal(res.state, "members_unavailable");
  assert.equal(res.unavailableAgents.length, 1);
});

test("classifyOnboardingState: returns ready when at least one member is ready", () => {
  const res = classifyOnboardingState(
    [
      makeAgent({ id: "a1", adapter: "claude", runtimeUnavailable: true }),
      makeAgent({ id: "a2", adapter: "deepseek", accountId: "acc_1", runtimeUnavailable: false }),
    ],
    [makeHarness({ id: "deepseek", installed: true, authStatus: "logged_out" })],
  );
  assert.equal(res.state, "ready");
  assert.deepEqual(res.readyAgents.map((a) => a.id), ["a2"]);
});

test("canLaunchHarnessLogin: treats omitted Go omitempty canLogin field as false", () => {
  // Real Go JSON output for DeepSeek / Pi omits `canLogin` when false.
  const omitted = JSON.parse('{"id":"deepseek","installed":true,"authStatus":"logged_out"}') as DetectedHarness;
  assert.equal(canLaunchHarnessLogin(omitted), false);
  assert.equal(canLaunchHarnessLogin(makeHarness({ id: "pi", canLogin: false })), false);
  assert.equal(canLaunchHarnessLogin(makeHarness({ id: "claude", canLogin: true })), true);
  assert.equal(canLaunchHarnessLogin(undefined), false);
});
