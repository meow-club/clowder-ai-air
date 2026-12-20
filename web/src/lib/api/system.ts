import type { ChangelogResponse, UpdateChannel, UpdateStatus } from "../desktopBridge.ts";
import type {
  FeedbackStatus,
  FeedbackSubmitRequest,
  FeedbackSubmitResponse,
} from "../feedback.ts";
import { tr } from "../i18n.ts";
import { req } from "./client.ts";
import type { Agent, Topic, TopicStatus } from "./topics.ts";

export interface ScheduleMeta {
  scheduleId: string;
  scheduleName: string;
  cronExpr?: string;
  manual?: boolean;
  checkOutput?: string;
}

export type ScheduleTopicMode = "reuse" | "new";

export type ScheduleCheckStatus = "" | "matched" | "skipped" | "error";

export interface ScheduleCheckResult {
  status: "matched" | "skipped" | "error";
  exitCode: number;
  stdout?: string;
  stderr?: string;
  summary: string;
  durationMs: number;
  truncated?: boolean;
  timedOut?: boolean;
  workingDir?: string;
}

export interface Schedule {
  id: string;
  name: string;
  cronExpr: string;
  timezone: string;
  prompt: string;
  checkCmd?: string;
  checkTimeoutSec?: number;
  agentIds: string[];
  projectPaths: string[];
  topicMode: ScheduleTopicMode;
  topicId?: string;
  freshSession: boolean;
  enabled: boolean;
  lastRunAt?: string;
  lastStatus?: string; // "" | "running" | "ok" | "error"
  lastError?: string;
  lastTopicId?: string;
  lastCheckAt?: string;
  lastCheckStatus?: ScheduleCheckStatus;
  lastCheckSummary?: string;
  nextRunAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PaseoSchedulePreview {
  paseoId: string;
  name: string;
  cronExpr: string;
  timezone: string;
  prompt: string;
  projectPaths?: string[];
  agentIds?: string[];
  enabled: boolean;
  alreadyImported: boolean;
}

export interface ScheduleRunSummary {
  messageId: string;
  topicId: string;
  topicTitle: string;
  topicStatus: TopicStatus;
  manual?: boolean;
  status: "running" | "ok" | "error";
  summary: string;
  triggeredAt: string;
}

export interface CompanionConfig {
  mainAgentId: string;
  topicId: string;
  autoOrganize: boolean;
  intervalHours: number;
  maxProactivePerDay: number;
  proactiveCooldownHours: number;
  lastOrganizedAt?: string;
  lastScannedCreatedAt?: string;
  lastOrganizeSummary?: string;
  lastOrganizeError?: string;
  proactiveDay?: string;
  proactiveSentToday: number;
  lastProactiveAt?: string;
  recentlyUpdatedIds: string[];
}

export interface CompanionMemory {
  id: string;
  title: string;
  prompt: string;
  maxChars: number;
  visibleAgents: string[];
  autoUpdate: boolean;
  syncCli: boolean;
  content: string;
  sources: string[];
  updatedAt?: string;
  sortOrder: number;
}

export interface CompanionOpenLoop {
  id: string;
  title: string;
  desc: string;
  whenLabel: string;
  dueAt?: string;
  status: "pending" | "done";
  sourceMemoryId?: string;
  sourceTopicId?: string;
  sourceTopicTitle?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CompanionSnapshot {
  config: CompanionConfig;
  organizing: boolean;
  memories: CompanionMemory[];
  loops: CompanionOpenLoop[];
}

export interface CompanionOrganizeResult {
  ran: boolean;
  skipped?: boolean;
  skipReason?: string;
  scannedTopics: number;
  scannedMessages: number;
  updatedIds: string[];
  updatedProfileIds?: string[];
  loopsAdded?: number;
  loopsUpdated?: number;
  loopsClosed?: number;
  hasMore?: boolean;
  proactiveSent: boolean;
  summary: string;
  error?: string;
}

export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  homepage?: string;
  kind: string;
  color?: string;
  iconUrl?: string;
  avatarUrl?: string;
  enabled: boolean;
  status: "active" | "disabled" | "error" | string;
  error?: string;
  sourceType: "git" | "archive" | "local" | "manual" | string;
  source?: string;
  subpath?: string;
  ref?: string;
  commit?: string;
  installedAt?: string;
  updatedAt?: string;
  dir: string;
  hasHook: boolean;
  hookActions?: string[];
  capabilities?: string[];
  uiSlots?: { slot: string; entry: string; title?: string }[]; contentProviders?: { extensions: string[]; entry: string; title?: string }[];
}

export interface PluginInstallRequest {
  source: string;
  subpath?: string;
  ref?: string;
  only?: string[];
}

export interface PluginInstallResult {
  installed: PluginInfo[];
  skipped?: string[];
  plugins: PluginInfo[];
}

export interface PluginUpdateResult {
  id: string;
  name: string;
  status: "updated" | "unchanged" | "failed";
  changeType?: "version" | "content" | "none";
  currentVersion: string;
  latestVersion?: string;
  currentCommit?: string;
  latestCommit?: string;
  error?: string;
}

export interface PluginUpdateCheckItem {
  checkable: boolean;
  changeType: "version" | "content" | "none";
  id: string;
  currentVersion: string;
  currentCommit?: string;
  latestVersion?: string;
  latestCommit?: string;
  updateAvailable: boolean;
  sourceType: string;
  source?: string;
  error?: string;
}

export interface DiscoveredPlugin {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  kind: string;
  color?: string;
  iconUrl?: string;
  repo: string;
  repoUrl: string;
  source: string;
  subpath?: string;
  defaultBranch?: string;
  owner?: string;
  ownerAvatar?: string;
  stars: number;
  license?: string;
  pushedAt?: string;
  official?: boolean;
  hasHook?: boolean;
  hookActions?: string[];
  capabilities?: string[];
  installed?: boolean;
  installedVersion?: string;
}

export interface PluginDiscoverResponse {
  topic: string;
  source: "catalog" | "github" | "cache" | string;
  updatedAt?: string;
  stale?: boolean;
  error?: string;
  plugins: DiscoveredPlugin[];
}

export interface CLIWorkingTopicRef {
  topicId: string;
  title: string;
  agentId?: string;
  agentName?: string;
}

export interface CLIInstallCapability {
  canInstall: boolean;
  method?: string;
  methodLabel?: string;
  source?: string;
  command?: string;
  terminalLabel?: string;
  url?: string;
  urlLabel?: string;
  missingPrereq?: string;
  prereqUrl?: string;
  note?: string;
}

export interface CLIUpdateStatus {
  id: string;
  label: string;
  binary: string;
  color?: string;
  iconUrl?: string;
  installed: boolean;
  path?: string;
  realPath?: string;
  version?: string;
  latest?: string;
  updateAvailable: boolean;
  via?: string;
  viaLabel?: string;
  command?: string;
  installHint?: string;
  install?: CLIInstallCapability;
  state: "idle" | "installing" | "updating" | "verifying" | "error";
  step?: string;
  progress?: number;
  error?: string;
  errorOutput?: string;
  workingTopics?: CLIWorkingTopicRef[];
  checkedAt?: string;
}

export interface CLIUpdateBatchFailure {
  id: string;
  label: string;
  error: string;
}

export interface CLIUpdateBatchStatus {
  running: boolean;
  total: number;
  done: number;
  currentId?: string;
  currentLabel?: string;
  changed?: string[];
  skipped?: string[];
  failed?: CLIUpdateBatchFailure[];
  finishedAt?: string;
}

export interface CLIUpdateSnapshot {
  revision?: number;
  clis: CLIUpdateStatus[];
  checking: boolean;
  updatableCount: number;
  checkedAt?: string;
  batch?: CLIUpdateBatchStatus;
  autoCheck: boolean;
  dismissedVersions?: Record<string, string>;
}

export type CLIUpgradeResult =
  | { ok: true; snapshot: CLIUpdateSnapshot }
  | { ok: false; workingTopics: CLIWorkingTopicRef[]; error: string };

export interface HealthSnapshot {
  status: string;
  adapters: string[];
  version?: string;
  os?: string;
}

export interface LegacySource {
  rootDir: string;
  activeDir: string;
  catCafeDir: string;
  kind: string;
  epoch: number;
  counts: { cats: number; providers: number; skills: number; mcps?: number; memories: number; transcripts: number };
  files: {
    catCatalog: string;
    accounts: string[];
    userPreferences: string;
    memoryDbs: string[];
    skillsDirs: string[];
    transcriptsDir: string;
  };
}

export interface LegacyDetectResponse {
  found: boolean;
  dismissed: boolean;
  lastTopicId?: string;
  activeSource: LegacySource | null;
  candidates: LegacySource[];
}

export interface StartLegacyMigrationResponse {
  topic: Topic;
  source: LegacySource;
}

export interface BranchResult {
  branchStatus?: "kept" | "deleted";
  branchReason?: "in_use" | "protected" | "changed_or_failed";
}
export interface PRHint {
  prVerifyHint?: "gh_missing" | "auth_required" | "unavailable";
  prUnverifiedCount?: number;
}
export interface WorktreeCleanupResult extends BranchResult {
  targetId: string;
  removed: boolean;
  reason?: string;
  file?: string;
  pid?: number;
  process?: string;
  probeUnavailable?: boolean;
  topicId?: string;
  agentIds?: string[];
}

export type StorageSizeState = "complete" | "partial" | "unmeasured";
export interface StorageEntry {
  prNumber?: number;
  sizeState?: StorageSizeState;
  orphan?: boolean;
  repoName?: string;
  repoPath?: string;
  group: "clowder" | "worktrees" | "cli" | "untracked";
  path: string;
  category: string;
  name: string;
  bytes: number;
  files: number;
  dirs: number;
  unreadableCount: number;
  skippedCount: number;
  cleanKind: string;
  cleanTargetId: string;
  projectId: string;
  lifecycle: string;
  topicId: string;
  agentIds: string[] | null;
  topChildren: { name: string; bytes: number; sizeState?: StorageSizeState }[] | null;
}

export interface StorageSnapshot extends PRHint {
  worktreeCheckFailed?: boolean;
  status: "idle" | "scanning" | "done" | "canceled" | "error";
  current: string;
  error: string;
  bytes: number;
  files: number;
  dirs: number;
  skippedCount: number;
  unreadableCount: number;
  truncated: boolean;
  cleanBytes: number;
  entries: StorageEntry[] | null;
  volumes: { name: string; free: number; total: number }[] | null;
}

export interface CommonsColumn {
  name: string;
  type: string;
  notNull: boolean;
  pk: boolean;
  defaultValue?: string;
}

export interface CommonsTableSummary {
  name: string;
  type: "table" | "view";
  rowCount: number;
  columns: CommonsColumn[];
  ddl: string;
  hasRowId: boolean;
  error?: string;
}

export interface CommonsOverview {
  exists: boolean;
  path: string;
  sizeBytes: number;
  updatedAt?: string;
  tables: CommonsTableSummary[];
}

export interface CommonsCell {
  value: string | number | boolean | null;
  isBlob?: boolean;
  blobBytes?: number;
  truncated?: boolean;
  charCount?: number;
}

export interface CommonsRow {
  rowKey: string;
  cells: CommonsCell[];
}

export interface CommonsRowsPage {
  table: string;
  type: "table" | "view";
  hasRowId: boolean;
  columns: CommonsColumn[];
  rows: CommonsRow[];
  totalRows: number;
  tableRows: number;
  limit: number;
  offset: number;
}

export interface CommonsRowDetail {
  table: string;
  rowKey: string;
  columns: CommonsColumn[];
  cells: CommonsCell[];
}

export const systemApi = {
  storageSnapshot: () => req<StorageSnapshot>("/api/v1/storage/snapshot"),
  scanStorage: (priorityPath?: string) => req<StorageSnapshot>("/api/v1/storage/scan", { method: "POST", body: JSON.stringify({ priorityPath }) }),
  cancelStorage: () => req<StorageSnapshot>("/api/v1/storage/scan/cancel", { method: "POST" }),
  revealStorage: (path: string) => req<void>("/api/v1/storage/reveal", {
    method: "POST", body: JSON.stringify({ path }),
  }),
  cleanWorktrees: (entries: StorageEntry[]) => req<{ freedBytes: number; results: WorktreeCleanupResult[] }>("/api/v1/storage/clean-worktrees", {
    method: "POST", body: JSON.stringify({ targets: entries.map(e => ({
      kind: e.cleanKind, targetId: e.cleanTargetId, projectId: e.projectId,
    })) }),
  }),
  cleanStorage: (entry: StorageEntry) => req<{ freedBytes: number }>("/api/v1/storage/clean", {
    method: "POST", body: JSON.stringify({
      kind: entry.cleanKind, targetId: entry.cleanTargetId, projectId: entry.projectId,
    }),
  }),
  detectLegacyMigration: (path?: string) =>
    req<LegacyDetectResponse>("/api/v1/migration/legacy-detect" + (path ? "?path=" + encodeURIComponent(path) : "")),
  dismissLegacyMigration: () =>
    req<{ dismissed: boolean }>("/api/v1/migration/dismiss", { method: "POST" }),
  startLegacyMigration: (opts: { sourceDir?: string; leadAgentId?: string }) =>
    req<StartLegacyMigrationResponse>("/api/v1/migration/start", { method: "POST", body: JSON.stringify(opts) }),

  // Health & Updates
  getHealth: (opts?: { timeoutMs?: number }) =>
    req<HealthSnapshot>("/api/v1/health", { timeoutMs: opts?.timeoutMs ?? 5_000 }),
  getFeedbackStatus: (opts?: { timeoutMs?: number }) =>
    req<FeedbackStatus>("/api/v1/feedback/status", {
      timeoutMs: opts?.timeoutMs ?? 15_000,
    }),
  getFeedbackLogSummary: (opts?: { timeoutMs?: number }) =>
    req<{ logSummary: string }>("/api/v1/feedback/log-summary", {
      timeoutMs: opts?.timeoutMs ?? 5_000,
    }),
  submitFeedback: (body: FeedbackSubmitRequest) =>
    req<FeedbackSubmitResponse>("/api/v1/feedback/submit", {
      method: "POST",
      body: JSON.stringify(body),
      timeoutMs: 60_000,
    }),
  getUpdateStatus: () => req<UpdateStatus>("/api/v1/update/status"),
  getChangelog: (
    params?: { from?: string; to?: string; limit?: number; channel?: UpdateChannel },
    signal?: AbortSignal,
  ) => {
    const sp = new URLSearchParams();
    if (params?.from) sp.set("from", params.from);
    if (params?.to) sp.set("to", params.to);
    if (params?.limit) sp.set("limit", String(params.limit));
    if (params?.channel) sp.set("channel", params.channel);
    const qs = sp.toString();
    return req<ChangelogResponse>(`/api/v1/update/changelog${qs ? `?${qs}` : ""}`, { signal });
  },
  getAutoCheck: () => req<{ enabled: boolean }>("/api/v1/update/auto-check"),
  setAutoCheck: (enabled: boolean) =>
    req<{ enabled: boolean }>("/api/v1/update/auto-check", {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }),
  getUpdateChannel: () => req<{ channel: UpdateChannel }>("/api/v1/update/channel"),
  setUpdateChannel: (channel: UpdateChannel) =>
    req<{ channel: UpdateChannel }>("/api/v1/update/channel", {
      method: "PUT",
      body: JSON.stringify({ channel }),
    }),
  checkUpdate: (automatic = false) =>
    req<UpdateStatus>(automatic ? "/api/v1/update/check?automatic=1" : "/api/v1/update/check", { method: "POST" }),
  applyUpdate: () => req<UpdateStatus>("/api/v1/update/apply", { method: "POST" }),

  // Local CLI Updates
  getCLIUpdates: () => req<CLIUpdateSnapshot>("/api/v1/cli-updates"),
  setCLIUpdateAutoCheck: (enabled: boolean) =>
    req<{ enabled: boolean }>("/api/v1/cli-updates/auto-check", {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }),
  dismissCLIUpdates: (versions: Record<string, string>) =>
    req<CLIUpdateSnapshot>("/api/v1/cli-updates/dismiss", {
      method: "POST",
      body: JSON.stringify({ versions }),
    }),
  checkCLIUpdates: (force = false) =>
    req<CLIUpdateSnapshot>(force ? "/api/v1/cli-updates/check?force=1" : "/api/v1/cli-updates/check", {
      method: "POST",
    }),
  upgradeCLI: async (id: string, force = false): Promise<CLIUpgradeResult> => {
    const res = await fetch(`/api/v1/cli-updates/${encodeURIComponent(id)}/upgrade`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ force }),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // ignore non-json
      }
    }
    if (res.status === 409 && parsed.code === "working_topics") {
      return {
        ok: false,
        workingTopics: (parsed.workingTopics as CLIWorkingTopicRef[]) ?? [],
        error: String(
          parsed.error || tr("当前有话题正在使用该 CLI", "Active topics are currently using this CLI"),
        ),
      };
    }
    if (!res.ok) {
      throw new Error(String(parsed.error || text || `HTTP ${res.status}`));
    }
    return { ok: true, snapshot: parsed as unknown as CLIUpdateSnapshot };
  },
  upgradeAllCLIs: (force = false) =>
    req<CLIUpdateSnapshot>("/api/v1/cli-updates/upgrade-all", {
      method: "POST",
      body: JSON.stringify({ force }),
    }),
  installCLI: (id: string) =>
    req<CLIUpdateSnapshot>(`/api/v1/cli-updates/${encodeURIComponent(id)}/install`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  cancelCLIUpdate: (id: string) =>
    req<CLIUpdateSnapshot>(`/api/v1/cli-updates/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      body: JSON.stringify({}),
    }),

  // External CLI Plugins
  listPlugins: () => req<{ plugins: PluginInfo[]; dir: string }>("/api/v1/plugins"),
  discoverPlugins: (opts?: { refresh?: boolean; direct?: boolean }) => {
    const params = new URLSearchParams();
    if (opts?.refresh) params.set("refresh", "1");
    if (opts?.direct) params.set("direct", "1");
    const qs = params.toString();
    return req<PluginDiscoverResponse>(`/api/v1/plugins/discover${qs ? `?${qs}` : ""}`);
  },
  installPlugin: (body: PluginInstallRequest) =>
    req<PluginInstallResult>("/api/v1/plugins/install", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  checkPluginUpdates: (id?: string) =>
    req<{ updates: PluginUpdateCheckItem[] }>("/api/v1/plugins/check-updates", {
      body: id ? JSON.stringify({ id }) : undefined,
      method: "POST",
    }),
  updatePlugin: (id: string) =>
    req<{ result: PluginUpdateResult; plugin: PluginInfo; plugins: PluginInfo[] }>(
      `/api/v1/plugins/${encodeURIComponent(id)}/update`,
      { method: "POST" },
    ),
  updateAllPlugins: (ids: string[]) =>
    req<{ results: PluginUpdateResult[]; updated: PluginInfo[]; errors?: string[]; plugins: PluginInfo[] }>(
      "/api/v1/plugins/update-all",
      { method: "POST", body: JSON.stringify({ ids }) },
    ),
  togglePlugin: (id: string, enabled: boolean) =>
    req<{ plugin: PluginInfo; plugins: PluginInfo[] }>(
      `/api/v1/plugins/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify({ enabled }) },
    ),
  removePlugin: (id: string) =>
    req<{ removed: string; plugins: PluginInfo[] }>(`/api/v1/plugins/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  reloadPlugins: () =>
    req<{ plugins: PluginInfo[] }>("/api/v1/plugins/reload", { method: "POST" }),

  getCompanion: () => req<CompanionSnapshot>("/api/v1/companion"),
  updateCompanionConfig: (body: {
    mainAgentId?: string;
    autoOrganize?: boolean;
    intervalHours?: number;
    maxProactivePerDay?: number;
    proactiveCooldownHours?: number;
  }) =>
    req<CompanionSnapshot>("/api/v1/companion/config", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  organizeCompanion: (asyncMode = true) =>
    req<CompanionOrganizeResult | { started: boolean }>(
      `/api/v1/companion/organize${asyncMode ? "?async=1" : ""}`,
      { method: "POST" },
    ),
  createCompanionMemory: (body: {
    title: string;
    prompt: string;
    maxChars: number;
    visibleAgents: string[];
    autoUpdate?: boolean;
    syncCli?: boolean;
    content?: string;
  }) =>
    req<CompanionMemory>("/api/v1/companion/memories", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateCompanionMemory: (
    id: string,
    body: {
      title?: string;
      prompt?: string;
      maxChars?: number;
      visibleAgents?: string[];
      autoUpdate?: boolean;
      syncCli?: boolean;
      content?: string;
      sources?: string[];
    },
  ) =>
    req<CompanionMemory>(`/api/v1/companion/memories/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteCompanionMemory: (id: string) =>
    req<{ deleted: boolean; id: string }>(
      `/api/v1/companion/memories/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
  createCompanionLoop: (body: {
    title: string;
    desc?: string;
    whenLabel?: string;
    dueAt?: string;
    sourceMemoryId?: string;
    sourceTopicId?: string;
    sourceTopicTitle?: string;
  }) =>
    req<CompanionOpenLoop>("/api/v1/companion/loops", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateCompanionLoop: (
    id: string,
    body: {
      title?: string;
      desc?: string;
      whenLabel?: string;
      dueAt?: string;
      status?: "pending" | "done";
      sourceTopicId?: string;
      sourceTopicTitle?: string;
    },
  ) =>
    req<CompanionOpenLoop>(`/api/v1/companion/loops/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteCompanionLoop: (id: string) =>
    req<{ deleted: boolean; id: string }>(
      `/api/v1/companion/loops/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),

  // Shared SQLite commons workspace (strictly read-only)
  getCommonsOverview: () => req<CommonsOverview>("/api/v1/commons/overview"),
  getCommonsTableRows: (
    tableName: string,
    opts?: { q?: string; sort?: string; dir?: "asc" | "desc"; limit?: number; offset?: number },
  ) => {
    const qs = new URLSearchParams();
    if (opts?.q) qs.set("q", opts.q);
    if (opts?.sort) qs.set("sort", opts.sort);
    if (opts?.dir) qs.set("dir", opts.dir);
    if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
    if (opts?.offset !== undefined) qs.set("offset", String(opts.offset));
    const tail = qs.toString() ? `?${qs.toString()}` : "";
    return req<CommonsRowsPage>(`/api/v1/commons/tables/${encodeURIComponent(tableName)}/rows${tail}`);
  },
  getCommonsTableRow: (tableName: string, rowid: string) =>
    req<CommonsRowDetail>(
      `/api/v1/commons/tables/${encodeURIComponent(tableName)}/row?rowid=${encodeURIComponent(rowid)}`,
    ),

  // Recurring Schedules
  listSchedules: () =>
    req<{ schedules: Schedule[]; paseoAvailable: PaseoSchedulePreview[] }>("/api/v1/schedules"),
  createSchedule: (body: {
    name: string;
    cronExpr: string;
    timezone?: string;
    prompt: string;
    checkCmd?: string;
    checkTimeoutSec?: number;
    agentIds?: string[];
    projectPaths?: string[];
    topicMode?: ScheduleTopicMode;
    topicId?: string;
    freshSession?: boolean;
    enabled?: boolean;
  }) =>
    req<Schedule>("/api/v1/schedules", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateSchedule: (
    id: string,
    body: Partial<{
      name: string;
      cronExpr: string;
      timezone: string;
      prompt: string;
      checkCmd: string;
      checkTimeoutSec: number;
      agentIds: string[];
      projectPaths: string[];
      topicMode: ScheduleTopicMode;
      topicId: string;
      freshSession: boolean;
      enabled: boolean;
    }>,
  ) =>
    req<Schedule>(`/api/v1/schedules/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteSchedule: (id: string) =>
    req<{ deleted: boolean }>(`/api/v1/schedules/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  runScheduleNow: (id: string, opts?: { skipCheck?: boolean }) =>
    req<{
      schedule: Schedule;
      triggered: boolean;
      checkResult?: ScheduleCheckResult;
      topicId: string;
      messageId: string;
    }>(`/api/v1/schedules/${encodeURIComponent(id)}/run`, {
      method: "POST",
      body: JSON.stringify({ skipCheck: Boolean(opts?.skipCheck) }),
    }),
  testScheduleCheck: (
    id: string | null,
    body?: {
      checkCmd?: string;
      checkTimeoutSec?: number;
      projectPaths?: string[];
      name?: string;
    },
  ) =>
    req<ScheduleCheckResult>(
      id
        ? `/api/v1/schedules/${encodeURIComponent(id)}/test-check`
        : "/api/v1/schedules/test-check",
      {
        method: "POST",
        body: JSON.stringify(body ?? {}),
      },
    ),
  listScheduleRuns: (id: string) =>
    req<{ runs: ScheduleRunSummary[] }>(`/api/v1/schedules/${encodeURIComponent(id)}/runs`),
  importPaseoSchedules: () =>
    req<{ imported: Schedule[]; skipped: number }>("/api/v1/schedules/import-paseo", {
      method: "POST",
    }),
};
