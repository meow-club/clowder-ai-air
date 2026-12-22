import { isAgentReady, type Agent, type DetectedHarness } from "./api.ts";

export type OnboardingState =
  | "ready"
  | "no_cli"
  | "installed_outdated"
  | "installed_unauth"
  | "detect_unknown"
  | "ready_no_members"
  | "members_unavailable";

export interface OnboardingSnapshot {
  state: OnboardingState;
  readyAgents: Agent[];
  unavailableAgents: Agent[];
  installedHarnesses: DetectedHarness[];
  readyUnaddedHarnesses: DetectedHarness[];
  outdatedInstalledHarnesses: DetectedHarness[];
  unauthInstalledHarnesses: DetectedHarness[];
  unknownInstalledHarnesses: DetectedHarness[];
}

export function isHarnessOutdated(
  harness: Pick<DetectedHarness, "compatStatus"> | null | undefined,
): boolean {
  return harness?.compatStatus === "outdated" || harness?.compatStatus === "incompatible";
}

/**
 * Single shared readiness gate for onboarding & member empty-state auto-add:
 * matches backend `readyAdaptersFromHarnesses` strictly (installed + logged_in + compatible).
 * Outdated, incompatible, logged_out, and unknown states are excluded from automatic creation.
 */
export function isHarnessReadyForAutoAdd(
  harness: Pick<DetectedHarness, "installed" | "authStatus" | "compatStatus"> | null | undefined,
): boolean {
  if (!harness?.installed) return false;
  if (isHarnessOutdated(harness)) return false;
  return harness.authStatus === "logged_in" && harness.compatStatus === "compatible";
}

export function formatMinVersionTag(version: string | undefined): string {
  const v = (version ?? "").trim();
  if (!v) return "";
  return v.startsWith("v") ? v : `v${v}`;
}

/**
 * True only when the backend explicitly advertises interactive login methods.
 * Go serializes `CanLogin` with `json:"canLogin,omitempty"`, so an omitted field means `false`.
 */
export function canLaunchHarnessLogin(
  harness: Pick<DetectedHarness, "canLogin"> | null | undefined,
): boolean {
  return harness?.canLogin === true;
}

export function classifyOnboardingState(
  agents: readonly Agent[],
  harnesses: readonly DetectedHarness[],
): OnboardingSnapshot {
  const readyAgents = agents.filter((a) => isAgentReady(a));
  const unavailableAgents = agents.filter((a) => !isAgentReady(a));
  const installedHarnesses = harnesses.filter((h) => h.installed);
  const existingAdapters = new Set(agents.map((a) => a.adapter));
  const outdatedInstalledHarnesses: DetectedHarness[] = [];
  const readyUnaddedHarnesses: DetectedHarness[] = [];
  const unauthInstalledHarnesses: DetectedHarness[] = [];
  const unknownInstalledHarnesses: DetectedHarness[] = [];

  for (const h of installedHarnesses) {
    if (isHarnessOutdated(h)) {
      outdatedInstalledHarnesses.push(h);
      continue;
    }
    if (h.authStatus === "logged_out") {
      unauthInstalledHarnesses.push(h);
      continue;
    }
    if (isHarnessReadyForAutoAdd(h)) {
      if (!existingAdapters.has(h.id)) {
        readyUnaddedHarnesses.push(h);
      }
      continue;
    }
    unknownInstalledHarnesses.push(h);
  }

  let state: OnboardingState;
  if (readyAgents.length > 0) {
    state = "ready";
  } else if (agents.length > 0) {
    state = "members_unavailable";
  } else if (readyUnaddedHarnesses.length > 0) {
    state = "ready_no_members";
  } else if (outdatedInstalledHarnesses.length > 0) {
    state = "installed_outdated";
  } else if (unauthInstalledHarnesses.length > 0) {
    state = "installed_unauth";
  } else if (unknownInstalledHarnesses.length > 0) {
    state = "detect_unknown";
  } else {
    state = "no_cli";
  }

  return {
    state,
    readyAgents,
    unavailableAgents,
    installedHarnesses,
    readyUnaddedHarnesses,
    outdatedInstalledHarnesses,
    unauthInstalledHarnesses,
    unknownInstalledHarnesses,
  };
}
