export type DesktopUpdateState =
  | "idle"
  | "checking"
  | "auth_required"
  | "up_to_date"
  | "available"
  | "downloading"
  | "installing"
  | "restarting"
  | "waiting_idle"
  | "error";

export type UpdateChannel = "stable" | "beta";

export type ChangelogCategory = "feature" | "improvement" | "fix";

export interface ChangelogItem {
  category: ChangelogCategory;
  text: string;
}

export interface ChangelogEntry {
  version: string;
  date?: string;
  items: ChangelogItem[];
}

export interface ChangelogResponse {
  currentVersion: string;
  fromVersion?: string;
  toVersion?: string;
  totalReleases: number;
  displayedReleases: number;
  rangeStart?: string;
  rangeEnd?: string;
  releases: ChangelogEntry[];
}

export interface UpdateReleaseNote {
  tag: string;
  name?: string;
  body?: string;
  items?: ChangelogItem[];
  htmlUrl?: string;
  publishedAt?: string;
  prerelease?: boolean;
}

export type UpdateProgressPhase =
  | "release"
  | "checksum"
  | "connecting"
  | "downloading"
  | "verifying"
  | "installing";

export type UpdateTarget = "cli" | "desktop";

export interface UpdateProgress {
  phase: UpdateProgressPhase;
  target: UpdateTarget;
  downloadedBytes: number;
  totalBytes?: number;
  bytesPerSecond: number;
  elapsedMs: number;
  idleMs?: number;
  stalled?: boolean;
}

export interface UpdateProgressEvent {
  progress: UpdateProgress;
}

export interface UpdateStatus {
  managed: boolean;
  runtimeKind: "desktop" | "server" | string;
  supportsHotHandover?: boolean;
  sourceName?: string;
  currentVersion: string;
  channel?: UpdateChannel;
  state: DesktopUpdateState;
  authRequired?: boolean;
  authLabel?: string;
  authHint?: string;
  available: boolean;
  latestVersion?: string;
  latestPrerelease?: boolean;
  releaseName?: string;
  releaseBody?: string;
  releaseUrl?: string;
  publishedAt?: string;
  releases?: UpdateReleaseNote[];
  canSelfUpdate: boolean;
  unsupportedReason?: string;
  workingTopics?: string[];
  progress?: UpdateProgress;
  error?: string;
  checkedAt?: string;
}
