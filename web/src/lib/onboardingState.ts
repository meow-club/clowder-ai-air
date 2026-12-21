import { isAgentReady, type Agent, type DetectedHarness } from "./api.ts";

export type OnboardingState =
  | "ready"
  | "no_cli"
  | "installed_unauth"
  | "ready_no_members"
  | "members_unavailable";

export interface OnboardingSnapshot {
  state: OnboardingState;
  readyAgents: Agent[];
  unavailableAgents: Agent[];
  installedHarnesses: DetectedHarness[];
  readyUnaddedHarnesses: DetectedHarness[];
  unauthInstalledHarnesses: DetectedHarness[];
}

export function classifyOnboardingState(
  agents: readonly Agent[],
  harnesses: readonly DetectedHarness[],
): OnboardingSnapshot {
  const readyAgents = agents.filter((a) => isAgentReady(a));
  const unavailableAgents = agents.filter((a) => !isAgentReady(a));
  const installedHarnesses = harnesses.filter((h) => h.installed);
  const existingAdapters = new Set(agents.map((a) => a.adapter));
  const readyUnaddedHarnesses = installedHarnesses.filter(
    (h) => h.authStatus !== "logged_out" && !existingAdapters.has(h.id),
  );
  const unauthInstalledHarnesses = installedHarnesses.filter(
    (h) => h.authStatus === "logged_out",
  );

  let state: OnboardingState;
  if (readyAgents.length > 0) {
    state = "ready";
  } else if (agents.length > 0) {
    state = "members_unavailable";
  } else if (readyUnaddedHarnesses.length > 0) {
    state = "ready_no_members";
  } else if (unauthInstalledHarnesses.length > 0) {
    state = "installed_unauth";
  } else {
    state = "no_cli";
  }

  return {
    state,
    readyAgents,
    unavailableAgents,
    installedHarnesses,
    readyUnaddedHarnesses,
    unauthInstalledHarnesses,
  };
}
