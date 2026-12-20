import type { ChangelogResponse, UpdateChannel, UpdateStatus } from "./desktopBridge";
export type {
  ChangelogCategory,
  ChangelogEntry,
  ChangelogItem,
  ChangelogResponse,
  DesktopUpdateState,
  UpdateChannel,
  UpdateReleaseNote,
  UpdateStatus,
} from "./desktopBridge";
import { relayClient } from "./relayClient.ts";
import { tr } from "./i18n.ts";
import type {
  FeedbackStatus,
  FeedbackSubmitRequest,
  FeedbackSubmitResponse,
} from "./feedback.ts";

export type UIStyle = "catcafe" | "minimal";
export type LocalePref = "auto" | "zh-CN" | "en";
export type Locale = "zh-CN" | "en";

export interface CatCafePreset {
  adapter: string;
  nickname: string;
  nicknameZh?: string;
  nicknameEn?: string;
  breed: string;
  breedEn?: string;
  minimalName: string;
  avatar: string;
  accentColor: string;
}

export interface UIStyleSnapshot {
  style: UIStyle;
  locale?: LocalePref;
  resolvedLocale?: Locale;
  presets: CatCafePreset[];
  agents?: Agent[];
}

export interface AgentProfile {
  summary: string;
  strengths: string;
  cautions: string;
  personality: string;
  moments: string;
  autoUpdate: boolean;
  sources: string[];
  updatedAt?: string;
}

export interface AgentProfilePatch {
  summary?: string;
  strengths?: string;
  cautions?: string;
  personality?: string;
  moments?: string;
  autoUpdate?: boolean;
  sources?: string[];
  clear?: boolean;
}

export interface Agent {
  id: string;
  name: string;
  displayName: string;
  customName?: boolean;
  avatar: string;
  color: string;
  adapter: "claude" | "codex" | "antigravity" | "pi" | "kimi" | "opencode" | "deepseek" | "grok" | "devin" | "gemini" | "mock" | string;
  accountId?: string;
  model: string;
  reasoningEffort: string;
  codexServiceTier?: "" | "default" | "priority";
  aliases: string[];
  profile?: AgentProfile;
  available: boolean;
  runtimeUnavailable?: boolean;
  runtimeUnavailableReason?: string;
  sortOrder?: number;
  createdAt: string;
  updatedAt: string;
}

/** True when an agent is both user-enabled and ready at runtime (CLI installed + valid credentials/subscription). */
export function isAgentReady(a: Pick<Agent, "available" | "runtimeUnavailable">): boolean {
  return Boolean(a.available) && !a.runtimeUnavailable;
}

export type GroupChanges = {
  order?: string[];
  expectedOrder?: string[];
  addGroups?: string[];
  removeGroups?: string[];
  assignments?: {topicId:string; groupName:string; expectedGroupName?:string}[];
};
export interface GroupResult {
  project: Project;
  updatedTopics: {topicId:string; groupName:string}[];
  previous: GroupChanges;
}

export interface Project {
  topicGroups?: string[];
  id: string;
  name: string;
  path: string;
  createdAt: string;
}

export type TopicStatus = "idle" | "working" | "needs_reply" | "error";

export interface Topic {
  groupName?: string;
  id: string;
  title: string;
  scheduleId?: string;
  status: TopicStatus;
  statusNote: string;
  needsReplyNote?: string;
  lastReadSeq: number;
  unreadCount: number;
  leadAgentId: string;
  endlessMode?: boolean;
  endlessRounds?: number;
  endlessGoal?: string;
  endlessGoalSource?: "agent" | "manual" | "";
  projects: Project[];
  tags?: string[];
  sourceTopicId?: string;
  sourceMessageId?: string;
  spawnDepth?: number;
  preferredAgentIds: string[];
  agentEfforts?: Record<string, string>;
  participantAgentIds?: string[];
  activeAgentIds?: string[];
  pinned: boolean;
  sortOrder?: number;
  archived: boolean;
  archivedAt?: string;
  createdAt: string;
  updatedAt: string;
  lastActivityAt?: string;
}

export interface TopicRelation {
  topic: Topic;
  role: "parent" | "child" | "sibling";
  tag?: string;
}

export interface SpawnSubtopicRequest {
  sourceMessageId?: string;
  title?: string;
  tags?: string[];
  targets?: string[];
  prompt?: string;
}

export interface SpawnSubtopicResult {
  topic: Topic;
  sourceTopic?: Topic;
  wokeTargets?: string[];
}

export interface ArchiveSubtreeResult {
  archivedIds: string[];
  skippedIds?: string[];
}

export interface ToolImage {
  url: string;
  name?: string;
  path?: string;
  mimeType?: string;
  size?: number;
}

export interface ToolEvent {
  id: string;
  type: "thinking" | "tool_use" | "tool_result" | "steer";
  toolName: string;
  input?: string;
  output?: string;
  status?: string;
  exitCode?: number;
  durationMs?: number;
  textOffset?: number;
  refMessageId?: string;
  images?: ToolImage[];
  timestamp: string;
}

export interface ActiveAgentState {
  agentId: string;
  messageId?: string;
  activity?: string;
  startedAt?: string;
  lastEventAt?: string;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  model?: string;
  requestedModel?: string;
  reasoningEffort?: string;
  effortSource?: "turn" | "topic" | "agent" | "default" | string;
  adapter?: string;
  account?: string;
  durationMs?: number;
  ttftMs?: number;
  toolCalls?: number;
}

export interface AccountQuotaWindow {
  name: string;
  group?: string;
  usedPercent: number;
  spanSeconds?: number;
  resetsAt?: string;
  display?: string;
}

export interface AdapterAccountCapability {
  id: string;
  label: string;
  installed: boolean;
  supported: boolean;
  accountKind?: "account" | "byok" | string;
  acceptsApiProviders?: boolean;
  canOAuthAdd: boolean;
  loginMethods?: AuthMethodSpec[];
  canTokenAdd: boolean;
  tokenLabel?: string;
  tokenPlaceholder?: string;
  tokenHint?: string;
  supportsQuota: boolean;
  supportsAutoSwitch: boolean;
  manualAddHint?: string;
  unsupportedReason?: string;
}

export interface APIProviderKeyProbe {
  windows?: AccountQuotaWindow[];
  status?: string;
  balance?: string;
  error?: string;
  invalid?: boolean;
  latencyMs?: number;
  readAt?: string;
}

export interface APIProviderKeyView {
  id: string;
  bindingId: string;
  alias: string;
  maskedKey: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
  probe?: APIProviderKeyProbe;
}

export interface APIProviderView {
  id: string;
  preset: string;
  name: string;
  protocol: "openai-completions" | "anthropic-messages" | string;
  baseUrl: string;
  models: string[];
  targets: Record<string, boolean>;
  keys: APIProviderKeyView[];
  createdAt: string;
  updatedAt: string;
}

export interface APIProviderPreset {
  id: string;
  name: string;
  protocol: string;
  defaultBaseUrl: string;
  keyPlaceholder: string;
  defaultModels?: string[];
  supportsQuota: boolean;
}

export type ProviderFocus = { kind: "add" } | { kind: "account"; id: string } | {
  kind: "provider";
  id?: string;
  preset?: string;
}

export interface APIProviderTarget {
  unavailable?: boolean;
  unavailableReason?: string;
  unavailableCommand?: string;
  id: string;
  label: string;
  installed: boolean;
  configHint?: string;
}

export interface AccountQuota {
  plan?: string;
  balance?: string;
  until?: string;
  windows: AccountQuotaWindow[];
  readAt?: string;
  error?: string;
}

export interface AccountView {
  id: string;
  adapter: string;
  user: string;
  email?: string;
  alias: string;
  plan?: string;
  until?: string;
  source?: string;
  authKind: "oauth" | "setup_token" | string;
  active: boolean;
  inPool: boolean;
  lapsed?: string;
  seenAt: string;
  updatedAt: string;
  quota?: AccountQuota;
}

export interface AccountsSnapshot {
  adapters: AdapterAccountCapability[];
  accounts: AccountView[];
  providers?: APIProviderView[];
  providerPresets?: APIProviderPreset[];
  providerTargets?: APIProviderTarget[];
  autoSwitch: Record<string, boolean>;
  dismissedLive?: Record<string, number>;
  magpieAvailable: boolean;
  magpieImportCount: number;
}

export interface AccountsImportResult {
  imported: number;
  skipped: number;
  names?: string[];
}

export interface ActionIntent {
  action: "handoff" | "parallel" | "done";
  targets?: string[];
  goal?: string;
  thenNotify?: string;
  effort?: string;
  title?: string;
}

export interface DecisionCard {
  question: string;
  options: string[];
  resolved?: string;
  resolvedBy?: string;
  resolvedAt?: string;
  resumeAgentId?: string;
}

export type WorkKind = "html" | "image" | "doc" | "media";

export interface WorkCardRef {
  agentName?: string;
  workId: string;
  slug: string;
  title: string;
  kind: WorkKind;
  version: number;
  fileName: string;
  note?: string;
}

export interface WorkVersion {
  id: string;
  workId: string;
  version: number;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  note?: string;
  excerpt?: string;
  sourcePath?: string;
  messageId?: string;
  agentId?: string;
  agentName?: string;
  rawUrl?: string;
  createdAt: string;
}

export interface Work {
  id: string;
  slug: string;
  title: string;
  kind: WorkKind;
  topicId?: string;
  topicTitle?: string;
  projectName?: string;
  agentId?: string;
  agentName?: string;
  latestVersion: number;
  latest?: WorkVersion;
  versions?: WorkVersion[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkDownloadResult {
  ok: boolean;
  path: string;
  index: number;
}

export interface Attachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  path?: string;
  isImage?: boolean;
  isText?: boolean;
  lines?: number;
  url?: string;
}

export interface TopicFileSearchHit {
  projectName: string;
  relPath: string;
  path: string;
  isDir: boolean;
}

export type EventMode = "wake" | "record" | "notify";

export interface EventMeta {
  sourceId: string;
  sourceName?: string;
  eventType?: string;
  title?: string;
  url?: string;
  externalId?: string;
  topicKey?: string;
  mode?: EventMode;
  local?: boolean;
}

export interface IngressSource {
  id: string;
  name: string;
  tokenPrefix?: string;
  hasToken: boolean;
  hasHmacSecret: boolean;
  defaultProjectId?: string;
  defaultTopicId?: string;
  defaultTargets?: string[];
  defaultMode: EventMode;
  maxWakesPerHour: number;
  enabled: boolean;
  lastEventAt?: string;
  createdAt: string;
  updatedAt: string;
}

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

export interface Message {
  id: string;
  topicId: string;
  seq: number;
  channel?: "public" | "dm";
  senderType: "user" | "agent" | "system" | "event" | "schedule";
  senderName?: string;
  agentId?: string;
  recipientAgentId?: string;
  peerTopicId?: string;
  peerTopicTitle?: string;
  peerDirection?: "in" | "out" | "";
  content: string;
  attachments?: Attachment[];
  thinking?: string;
  toolEvents?: ToolEvent[];
  action?: ActionIntent;
  decision?: DecisionCard;
  approvalId?: string;
  workRef?: WorkCardRef;
  workRefs?: WorkCardRef[];
  eventMeta?: EventMeta;
  scheduleMeta?: ScheduleMeta;
  routingNote?: string;
  pingReason?: string;
  status: "streaming" | "complete" | "error" | "interrupted";
  streamRev?: number;
  triggerMessageId?: string;
  hopDepth?: number;
  usage?: Usage;
  errorText?: string;
  createdAt: string;
}

export interface ApprovalPreviewRow {
  label: string;
  value: string;
  mono?: boolean;
}

export interface ApprovalOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface Approval {
  id: string;
  topicId: string;
  topicTitle?: string;
  sourceMessageId?: string;
  cardMessageId?: string;
  agentId?: string;
  agentName?: string;
  kind: "decision" | "action";
  actionType: string;
  actionLabel?: string;
  title: string;
  summary?: string;
  payloadJson?: string;
  preview?: ApprovalPreviewRow[];
  options?: ApprovalOption[];
  allowNote: boolean;
  status: "pending" | "approved" | "rejected" | "canceled";
  chosenOption?: string;
  decisionReason?: string;
  decidedBy?: string;
  decidedAt?: string;
  execStatus: "none" | "succeeded" | "failed";
  execResultJson?: string;
  execSummary?: string;
  execError?: string;
  wakePolicy: "always" | "on_reject" | "never";
  createdAt: string;
  updatedAt: string;
}

export interface InboxSnapshot {
  pendingApprovals: Approval[];
  handledApprovals: Approval[];
  attentionTopics: Topic[];
}

export interface TopicAutoArchiveStatus {
  enabled: boolean;
  days: number;
  eligibleCount: number;
}

export interface TopicAutoArchiveSweepResult {
  archivedCount: number;
  archivedIds: string[];
  eligibleCount: number;
}

export interface RoutingDecision {
  targetAgentIds: string[];
  steeredAgentIds?: string[];
  interruptedAgentIds?: string[];
  mode: "execute" | "ideate";
  critique: boolean;
  explicit: boolean;
  layer: string;
  reason?: string;
}

export interface ModelOption {
  serviceTiers?: string[];
  resolvedModel?: string;
  id: string;
  label?: string;
  group?: string;
  description?: string;
  isDefault?: boolean;
  effortLevels?: string[];
  defaultEffort?: string;
}

export interface AuthMethodSpec {
  id: string;
  label: string;
}

export interface LoginFlowSnapshot {
  flowId: string;
  adapter: string;
  label: string;
  method: string;
  methodLabel: string;
  methods?: AuthMethodSpec[];
  status: "starting" | "waiting" | "succeeded" | "failed" | "cancelled";
  authUrl?: string;
  browserLaunched?: boolean;
  userCode?: string;
  acceptsInput?: boolean;
  account?: string;
  output?: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface AuthRequiredEvent {
  topicId: string;
  messageId: string;
  agentId: string;
  agentName: string;
  adapter: string;
  error?: string;
}

export interface DetectedHarness {
  id: string;
  label: string;
  binary: string;
  color?: string;
  iconUrl?: string;
  source?: "builtin" | "plugin" | string;
  pluginId?: string;
  pluginVersion?: string;
  supportsSteer?: boolean;
  installed: boolean;
  path?: string;
  version?: string;
  models: string[];
  modelOptions?: ModelOption[];
  modelsSource?: "live" | "fallback" | string;
  defaultModel?: string;
  defaultModelLabel?: string;
  defaultEffortLevels?: string[];
  defaultEffort?: string;
  authStatus?: "logged_in" | "logged_out" | "unknown" | string;
  authAccount?: string;
  authDetail?: string;
  canLogin?: boolean;
  loginMethods?: AuthMethodSpec[];
  loginManualHint?: string;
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

export interface TopicSearchHit {
  topicId: string;
  title: string;
  status: TopicStatus;
  archived?: boolean;
  projects?: Project[];
  updatedAt: string;
}

export interface MessageSearchHit {
  topicId: string;
  topicTitle: string;
  archived?: boolean;
  projects?: Project[];
  messageId: string;
  seq: number;
  channel?: "public" | "dm";
  senderType: "user" | "agent" | "system" | "event" | "schedule";
  senderName?: string;
  agentId?: string;
  recipientAgentId?: string;
  snippet: string;
  createdAt: string;
}

export interface SearchResult {
  query: string;
  topics: TopicSearchHit[];
  messages: MessageSearchHit[];
}

export interface DirListing {
  path: string;
  parent: string;
  dirs: { name: string; path: string }[];
}

export interface TreeEntry {
  name: string;
  path: string;
  isDir: boolean;
  hidden?: boolean;
  modTime?: number;
}

export interface TreeListing {
  path: string;
  entries: TreeEntry[];
  truncated?: boolean;
  error?: string;
}

export interface FSSearchHit {
  repoId: string;
  repoName: string;
  name: string;
  path: string;
  relPath: string;
  isDir: boolean;
  hidden?: boolean;
}

export interface WorktreeAgent {
  agentId: string;
  displayName: string;
  adapter: string;
  working: boolean;
  activity?: string;
}

export interface WorktreeEntry {
  path: string;
  dirName: string;
  branch: string;
  head?: string;
  isMain: boolean;
  lifecycle: "main" | "working" | "pending" | "merged" | "locked" | "check_failed";
  removable: boolean;
  prunable?: boolean;
  topicId?: string;
  topicTitle?: string;
  isCurrentTopic?: boolean;
  activity?: string;
  agents: WorktreeAgent[];
}

export interface ProjectWorktrees {
  projectId: string;
  projectName: string;
  projectPath: string;
  isGitRepo: boolean;
  mainBranch?: string;
  worktrees: WorktreeEntry[];
  error?: string;
}

export interface RemoveWorktreesResult {
  removed: string[];
  failed: { path: string; error: string }[];
  repos: ProjectWorktrees[];
}

export interface GitChangeFile {
  path: string;
  relPath: string;
  status: "M" | "A" | "D" | "R" | "U" | string;
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
}

export interface GitRepoStatus {
  projectId: string;
  projectName: string;
  projectPath: string;
  isGitRepo: boolean;
  branch?: string;
  files: GitChangeFile[];
  error?: string;
}

export interface GitDiffResult {
  repoPath: string;
  repoName: string;
  relPath: string;
  fullPath: string;
  diff: string;
  truncated?: boolean;
  isBinary?: boolean;
  untracked?: boolean;
}

export interface PickFolderResult {
  path?: string;
  name?: string;
  canceled?: boolean;
  unsupported?: boolean;
}

export interface LocalPathItem {
  path: string;
  name: string;
  isDir: boolean;
  size?: number;
}

export interface ReadClipboardPathsResult {
  paths: LocalPathItem[];
  unsupported?: boolean;
}

export interface PickFilesResult {
  paths?: LocalPathItem[];
  canceled?: boolean;
  unsupported?: boolean;
}

export type TopicFilePreviewKind =
  | "image"
  | "pdf"
  | "video"
  | "audio"
  | "html"
  | "text"
  | "binary"
  | "dir";

export interface TopicFilePreview {
  path: string;
  relPath: string;
  name: string;
  size: number;
  language?: string;
  totalLines?: number;
  startLine?: number;
  endLine?: number;
  focusStart?: number;
  focusEnd?: number;
  content?: string;
  truncated?: boolean;
  isDir?: boolean;
  isImage?: boolean;
  isBinary?: boolean;
  previewKind?: TopicFilePreviewKind;
  mimeType?: string;
  rawUrl?: string;
  downloadUrl?: string;
  sandboxUrl?: string;
  entries?: TreeEntry[];
}

export function topicVisualUrl(topicId: string, fileName: string): string {
  return `/api/v1/topics/${encodeURIComponent(topicId)}/visuals/${encodeURIComponent(fileName)}`;
}

export function topicFileRawUrl(topicId: string, filePath: string): string {
  return `/api/v1/topics/${encodeURIComponent(topicId)}/file?path=${encodeURIComponent(filePath)}&raw=1`;
}

export function topicFileDownloadUrl(topicId: string, filePath: string): string {
  return `/api/v1/topics/${encodeURIComponent(topicId)}/file?path=${encodeURIComponent(filePath)}&download=1`;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly path?: string;

  constructor(status: number, message: string, code?: string, path?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.path = path;
  }
}

export interface ReqOptions extends RequestInit {
  timeoutMs?: number;
}

const apiNetworkErrorListeners = new Set<(err: ApiError) => void>();

export function subscribeApiNetworkErrors(fn: (err: ApiError) => void): () => void {
  apiNetworkErrorListeners.add(fn);
  return () => {
    apiNetworkErrorListeners.delete(fn);
  };
}

function notifyApiNetworkError(err: ApiError): void {
  for (const fn of Array.from(apiNetworkErrorListeners)) {
    try {
      fn(err);
    } catch {
      // isolate listener errors
    }
  }
}

export function isBackendReachabilityError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.code === "network_error" || err.code === "timeout";
  }
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes("failed to fetch") ||
      msg.includes("load failed") ||
      msg.includes("networkerror") ||
      msg.includes("fetch failed") ||
      msg.includes("econnrefused") ||
      msg.includes("err_connection_refused")
    );
  }
  return false;
}

export function formatUIStyleSaveError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === "timeout") {
      return tr(
        "切换超时，未收到本地服务响应，已保留当前风格",
        "Switch timed out — no response from local service; kept current style",
      );
    }
    if (err.code === "network_error") {
      return tr(
        "无法连接到本地服务，切换未保存，已保留当前风格",
        "Cannot connect to local service — switch not saved; kept current style",
      );
    }
    return tr(
      `切换未保存（${err.message}），已保留当前风格`,
      `Switch not saved (${err.message}); kept current style`,
    );
  }
  if (isBackendReachabilityError(err)) {
    return tr(
      "无法连接到本地服务，切换未保存，已保留当前风格",
      "Cannot connect to local service — switch not saved; kept current style",
    );
  }
  if (err instanceof Error && err.message.trim()) {
    const msg = err.message.trim();
    return tr(
      `切换未保存（${msg}），已保留当前风格`,
      `Switch not saved (${msg}); kept current style`,
    );
  }
  return tr("切换未保存，已保留当前风格", "Switch not saved; kept current style");
}

async function req<T>(path: string, init?: ReqOptions, hostId?: string): Promise<T> {
  const { timeoutMs, signal: callerSignal, ...fetchInit } = init ?? {};
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  let onCallerAbort: (() => void) | null = null;

  if (timeoutMs && timeoutMs > 0 && typeof AbortController !== "undefined") {
    controller = new AbortController();
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort(callerSignal.reason);
      } else {
        onCallerAbort = () => controller?.abort(callerSignal.reason);
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }
    timer = setTimeout(() => {
      timedOut = true;
      controller?.abort();
    }, timeoutMs);
  }

  let res: {
    ok: boolean;
    status: number;
    statusText: string;
    json: () => Promise<unknown> | unknown;
  };
  try {
    if (relayClient.isRemoteMode()) {
      res = await relayClient.request(path, {
        ...fetchInit,
        timeoutMs,
        headers: {
          "Content-Type": "application/json",
          ...(fetchInit.headers ?? {}),
        },
      }, hostId);
    } else {
      res = await fetch(path, {
        ...fetchInit,
        signal: controller ? controller.signal : callerSignal,
        headers: {
          "Content-Type": "application/json",
          ...(fetchInit.headers ?? {}),
        },
      });
    }
  } catch (err) {
    if (timedOut) {
      const apiErr = new ApiError(
        0,
        tr("请求超时，未收到本地服务响应", "Request timed out — no response from local service"),
        "timeout",
      );
      notifyApiNetworkError(apiErr);
      throw apiErr;
    }
    if (callerSignal?.aborted) {
      throw err;
    }
    const apiErr = new ApiError(
      0,
      tr(
        "无法连接到本地服务，请确认服务正在运行",
        "Cannot connect to local service — please make sure it is running",
      ),
      "network_error",
    );
    notifyApiNetworkError(apiErr);
    throw apiErr;
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }

  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    let code: string | undefined;
    let errPath: string | undefined;
    try {
      const data = (await res.json()) as { error?: string; code?: string; path?: string };
      if (data.error) msg = data.error;
      if (data.code) code = data.code;
      if (data.path) errPath = data.path;
    } catch {
      // ignore non-JSON
    }
    throw new ApiError(res.status, msg, code, errPath);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export interface RelayPairedClient {
  clientId: string;
  name: string;
  signPub: string;
  pairedAt: string;
  lastSeenAt?: string;
}

export type FriendTransportVia = "lan" | "relay" | "offline";

export interface FriendCat {
  id: string;
  name: string;
  role?: string;
  color?: string;
  avatar?: string;
  adapter?: string;
  isDefault?: boolean;
}

export interface FriendProfileConfig {
  displayName: string;
  defaultCatId?: string;
  exposedCatIds?: string[];
  lanEnabled: boolean;
  lanPort: number;
  extraLanAddrs?: string[];
}

export interface FriendView {
  deviceId: string;
  fingerprint: string;
  name: string;
  deviceName?: string;
  relayUrl?: string;
  lanAddrs: string[];
  manualLanAddrs: string[];
  cats: FriendCat[];
  topicId?: string;
  addedAt: string;
  lastContactAt?: string;
  status: FriendTransportVia;
  latencyMs?: number;
  activeAddr?: string;
}

export interface FriendsSnapshot {
  deviceId: string;
  fingerprint: string;
  profile: FriendProfileConfig;
  exposedCats: FriendCat[];
  effectiveLanPort: number;
  detectedLanAddrs: string[];
  lanListening: boolean;
  lanError?: string;
  relayUrl: string;
  relayConnected: boolean;
  relayError?: string;
  friends: FriendView[];
}

export interface FriendActiveInvite {
  code: string;
  shortCode?: string;
  offlineCode?: string;
  mode?: "short" | "offline";
  qrSvg?: string;
  qrHasCenter?: boolean;
  offlineQrSvg?: string;
  expiresAt: string;
  deviceId: string;
  fingerprint: string;
  displayName: string;
  lanAddrs: string[];
  relayUrl: string;
  exposedCats: FriendCat[];
}

export interface FriendSendResult {
  delivered: boolean;
  offline?: boolean;
  friendDeviceId: string;
  friendName: string;
  targetCat: string;
  threadId: string;
  via: FriendTransportVia;
  latencyMs?: number;
  error?: string;
}

export interface RelayStatusView {
  enabled: boolean;
  connected: boolean;
  lastError?: string;
  relayUrl: string;
  defaultRelayUrl: string;
  customRelayUrl: string;
  usingCustom: boolean;
  hasToken: boolean;
  deviceId: string;
  fingerprint: string;
  deviceName: string;
  activeSessions: number;
  clients: RelayPairedClient[];
}

export interface RelayActivePairing {
  url: string;
  qrSvg: string;
  expiresAt: string;
  deviceId: string;
  deviceName: string;
  fingerprint: string;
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

export interface WorktreeCleanupResult {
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

export interface StorageEntry {
  group: "clowder" | "worktrees" | "cli";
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
  topChildren: { name: string; bytes: number }[] | null;
}

export interface StorageSnapshot {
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

export const api = {
  storageSnapshot: () => req<StorageSnapshot>("/api/v1/storage/snapshot"),
  scanStorage: () => req<StorageSnapshot>("/api/v1/storage/scan", { method: "POST" }),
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

  // UI Style & Locale
  getUIStyle: (opts?: { timeoutMs?: number }) =>
    req<UIStyleSnapshot>("/api/v1/ui-style", { timeoutMs: opts?.timeoutMs ?? 8_000 }),
  setUIStyle: (style: UIStyle, opts?: { timeoutMs?: number }) =>
    req<UIStyleSnapshot & { agents: Agent[] }>("/api/v1/ui-style", {
      method: "PUT",
      body: JSON.stringify({ style }),
      timeoutMs: opts?.timeoutMs ?? 10_000,
    }),
  setLocale: (locale: LocalePref, opts?: { timeoutMs?: number }) =>
    req<UIStyleSnapshot & { agents: Agent[] }>("/api/v1/ui-style", {
      method: "PUT",
      body: JSON.stringify({ locale }),
      timeoutMs: opts?.timeoutMs ?? 10_000,
    }),

  // Agents
  listAgents: () => req<{ agents: Agent[] }>("/api/v1/agents").then((r) => r.agents),
  createAgent: (a: Partial<Agent>) =>
    req<Agent>("/api/v1/agents", { method: "POST", body: JSON.stringify(a) }),
  syncDetectedAgents: (adapters?: string[]) =>
    req<{
      created: Agent[];
      agents: Agent[];
      installedAdapters: string[];
      readyAdapters?: string[];
      skippedUnauthenticated?: string[];
    }>(
      "/api/v1/agents/sync-detected",
      {
        method: "POST",
        body: JSON.stringify(adapters && adapters.length > 0 ? { adapters } : {}),
      },
    ),
  updateAgent: (id: string, a: Partial<Agent> & { resetDefaultName?: boolean }) =>
    req<Agent>(`/api/v1/agents/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(a) }),
  updateAgentProfile: (id: string, patch: AgentProfilePatch) =>
    req<Agent>(`/api/v1/agents/${encodeURIComponent(id)}/profile`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  reorderAgents: (ids: string[]) =>
    req<{ agents: Agent[] }>("/api/v1/agents/order", {
      method: "PUT",
      body: JSON.stringify({ ids }),
    }).then((r) => r.agents),
  deleteAgent: (id: string) =>
    req<void>(`/api/v1/agents/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // Projects
  suggestGroups: (id: string, options: {scope: "all"|"ungrouped"; mode: "prefer_existing"|"existing_only"; granularity: "auto"|"compact"|"detailed"; agentId: string}, signal: AbortSignal) =>
    req<{otherGroup:string; assignments: {topicId:string; groupName:string; expectedGroupName:string}[]}>("/api/v1/projects/"+encodeURIComponent(id)+"/topic-groups/suggest", {
      method:"POST", body:JSON.stringify(options), signal
    }),
  changeGroups: (id:string, method:string, body:unknown) =>
    req<GroupResult | Project>("/api/v1/projects/"+encodeURIComponent(id)+"/topic-groups"+(method==="apply"?"/apply":""), {
      method: method==="apply"?"POST":method, body: JSON.stringify(body)
    }),
  listProjects: () => req<{ projects: Project[] }>("/api/v1/projects").then((r) => r.projects),
  createProject: (p: { name?: string; path: string }) =>
    req<Project>("/api/v1/projects", { method: "POST", body: JSON.stringify(p) }),
  deleteProject: (id: string) =>
    req<void>(`/api/v1/projects/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // Topics
  listTopics: (opts?: { archived?: "only" | "all" }) => {
    const qs = opts?.archived ? `?archived=${encodeURIComponent(opts.archived)}` : "";
    return req<{ topics: Topic[] }>(`/api/v1/topics${qs}`).then((r) => r.topics);
  },
  getTopic: (id: string) =>
    req<{
      topic: Topic;
      activeAgents: string[];
      activeAgentStates?: Record<string, ActiveAgentState>;
    }>(`/api/v1/topics/${encodeURIComponent(id)}`),
  createTopic: (t: {
    title?: string;
    leadAgentId?: string;
    endlessMode?: boolean;
    endlessGoal?: string;
    pinned?: boolean;
    projectIds?: string[];
    projectPaths?: string[];
    tags?: string[];
    sourceTopicId?: string;
    sourceMessageId?: string;
    preferredAgentIds?: string[];
    agentEfforts?: Record<string, string>;
  }) => req<Topic>("/api/v1/topics", { method: "POST", body: JSON.stringify(t) }),
  updateTopic: (id: string, patch: Partial<Topic>) =>
    req<Topic>(`/api/v1/topics/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  setTopicTags: (id: string, tags: string[]) =>
    req<Topic>(`/api/v1/topics/${encodeURIComponent(id)}/tags`, {
      method: "PUT",
      body: JSON.stringify({ tags }),
    }),
  listTopicRelations: (id: string) =>
    req<{ relations: TopicRelation[] }>(`/api/v1/topics/${encodeURIComponent(id)}/relations`).then(
      (r) => r.relations ?? [],
    ),
  spawnSubtopic: (sourceTopicId: string, body: SpawnSubtopicRequest) =>
    req<SpawnSubtopicResult>(`/api/v1/topics/${encodeURIComponent(sourceTopicId)}/spawn`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  archiveTopicSubtree: (id: string, tagPrefix?: string) =>
    req<ArchiveSubtreeResult>(`/api/v1/topics/${encodeURIComponent(id)}/archive-subtree`, {
      method: "POST",
      body: JSON.stringify(tagPrefix ? { tagPrefix } : {}),
    }),
  archiveTagBranch: (tagPrefix: string) =>
    req<ArchiveSubtreeResult>("/api/v1/topics/archive-tag", {
      method: "POST",
      body: JSON.stringify({ tagPrefix }),
    }),
  unarchiveTopicsBatch: (topicIds: string[]) =>
    req<{ topics: Topic[] }>("/api/v1/topics/unarchive-batch", {
      method: "POST",
      body: JSON.stringify({ topicIds }),
    }).then((r) => r.topics ?? []),
  reorderTopics: (topicIds: string[]) =>
    req<{ topics: Topic[] }>("/api/v1/topics/reorder", {
      method: "PUT",
      body: JSON.stringify({ topicIds }),
    }).then((r) => r.topics),
  setTopicProjects: (id: string, body: { projectIds?: string[]; projectPaths?: string[] }) =>
    req<Topic>(`/api/v1/topics/${encodeURIComponent(id)}/projects`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteTopic: (id: string) =>
    req<void>(`/api/v1/topics/${encodeURIComponent(id)}`, { method: "DELETE" }),
  getTopicAutoArchive: () => req<TopicAutoArchiveStatus>("/api/v1/topics/auto-archive"),
  saveTopicAutoArchive: (cfg: { enabled: boolean; days: number }) =>
    req<TopicAutoArchiveStatus>("/api/v1/topics/auto-archive", {
      method: "PUT",
      body: JSON.stringify(cfg),
    }),
  runTopicAutoArchive: () =>
    req<TopicAutoArchiveSweepResult>("/api/v1/topics/auto-archive/run", {
      method: "POST",
    }),
  markTopicRead: (id: string, upToSeq?: number) =>
    req<Topic>(`/api/v1/topics/${encodeURIComponent(id)}/read`, {
      method: "POST",
      body: JSON.stringify(upToSeq ? { upToSeq } : {}),
    }),
  markTopicUnread: (id: string) =>
    req<Topic>(`/api/v1/topics/${encodeURIComponent(id)}/unread`, {
      method: "POST",
    }),
  dismissNeedsReply: (id: string) =>
    req<Topic>(`/api/v1/topics/${encodeURIComponent(id)}/dismiss`, {
      method: "POST",
    }),

  // Messages, Decisions & Routing
  listMessages: (
    topicId: string,
    opts?: { compact?: boolean; limit?: number; beforeSeq?: number },
  ) => {
    const qs = new URLSearchParams();
    if (opts?.compact) qs.set("compact", "1");
    if (opts?.limit && opts.limit > 0) qs.set("limit", String(opts.limit));
    if (opts?.beforeSeq && opts.beforeSeq > 0) qs.set("beforeSeq", String(opts.beforeSeq));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return req<{
      messages: Message[];
      activeAgents: string[];
      activeAgentStates?: Record<string, ActiveAgentState>;
      queue?: TopicQueueSnapshot;
      hasMore?: boolean;
      oldestSeq?: number;
    }>(`/api/v1/topics/${encodeURIComponent(topicId)}/messages${suffix}`);
  },
  postMessage: (
    topicId: string,
    content: string,
    opts?: string | { senderName?: string; attachmentIds?: string[]; delivery?: DeliveryMode },
  ) => {
    const senderName = typeof opts === "string" ? opts : opts?.senderName ?? "";
    const attachmentIds = typeof opts === "string" ? undefined : opts?.attachmentIds;
    const delivery = typeof opts === "string" ? undefined : opts?.delivery;
    return req<{
      message: Message;
      routing: RoutingDecision;
      queued?: boolean;
      queuedEntry?: QueueEntry;
      queue?: TopicQueueSnapshot;
    }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/messages`,
      {
        method: "POST",
        body: JSON.stringify({
          content,
          senderName,
          ...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : {}),
          ...(delivery ? { delivery } : {}),
        }),
      },
    );
  },
  uploadAttachment: async (file: File, topicId?: string): Promise<Attachment> => {
    const form = new FormData();
    form.append("file", file, file.name);
    if (topicId) form.append("topicId", topicId);
    const res = relayClient.isRemoteMode()
      ? await relayClient.request("/api/v1/attachments", {
          method: "POST",
          body: form,
        })
      : await fetch("/api/v1/attachments", {
          method: "POST",
          body: form,
        });
    if (!res.ok) {
      let msg = `${res.status} ${res.statusText}`;
      try {
        const data = (await res.json()) as { error?: string };
        if (data.error) msg = data.error;
      } catch {
        // ignore non-JSON
      }
      throw new Error(msg);
    }
    return (await res.json()) as Attachment;
  },
  deleteAttachment: (attId: string, topicId?: string) => {
    const qs = topicId ? `?topicId=${encodeURIComponent(topicId)}` : "";
    return req<void>(`/api/v1/attachments/${encodeURIComponent(attId)}${qs}`, {
      method: "DELETE",
    });
  },
  searchTopicFiles: (topicId: string, q: string, limit = 16) => {
    const qs = new URLSearchParams();
    if (q) qs.set("q", q);
    if (limit > 0) qs.set("limit", String(limit));
    return req<{ files: TopicFileSearchHit[] }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/files/search?${qs.toString()}`,
    ).then((r) => r.files);
  },
  resolveDecision: (topicId: string, msgId: string, option: string, resolvedBy = "") =>
    req<Message>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/decisions/${encodeURIComponent(msgId)}/resolve`,
      { method: "POST", body: JSON.stringify({ option, resolvedBy }) },
    ),
  getRelayStatus: () => req<RelayStatusView>("/api/v1/relay/status"),
  updateRelayConfig: (patch: {
    enabled?: boolean;
    relayUrl?: string;
    token?: string;
    clearToken?: boolean;
    deviceName?: string;
  }) =>
    req<RelayStatusView>("/api/v1/relay/config", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  createRelayPairing: () =>
    req<RelayActivePairing>("/api/v1/relay/pair", {
      method: "POST",
    }),
  renameRelayClient: (clientId: string, name: string) =>
    req<RelayStatusView>(`/api/v1/relay/clients/${encodeURIComponent(clientId)}`, {
      method: "PATCH",
      body: JSON.stringify({ name }),
    }),
  revokeRelayClient: (clientId: string) =>
    req<RelayStatusView>(`/api/v1/relay/clients/${encodeURIComponent(clientId)}`, {
      method: "DELETE",
    }),

  getFriends: () => req<FriendsSnapshot>("/api/v1/friends"),
  updateFriendsProfile: (patch: {
    displayName?: string;
    defaultCatId?: string;
    exposedCatIds?: string[];
    lanEnabled?: boolean;
    lanPort?: number;
    extraLanAddrs?: string[];
  }) =>
    req<FriendsSnapshot>("/api/v1/friends/profile", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  createFriendInvite: () =>
    req<FriendActiveInvite>("/api/v1/friends/invite", {
      method: "POST",
      body: "{}",
    }),
  addFriend: (code: string, alias = "") =>
    req<{ friend: FriendView; via: FriendTransportVia; snapshot: FriendsSnapshot }>(
      "/api/v1/friends/add",
      {
        method: "POST",
        body: JSON.stringify({ code, alias }),
      },
    ),
  updateFriend: (
    deviceId: string,
    patch: { name?: string; manualLanAddrs?: string[] },
  ) =>
    req<FriendsSnapshot>(`/api/v1/friends/${encodeURIComponent(deviceId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  removeFriend: (deviceId: string) =>
    req<FriendsSnapshot>(`/api/v1/friends/${encodeURIComponent(deviceId)}`, {
      method: "DELETE",
    }),
  probeFriend: (deviceId: string) =>
    req<{ friend: FriendView; snapshot: FriendsSnapshot }>(
      `/api/v1/friends/${encodeURIComponent(deviceId)}/probe`,
      { method: "POST", body: "{}" },
    ),
  ensureFriendTopic: (deviceId: string) =>
    req<Topic>(`/api/v1/friends/${encodeURIComponent(deviceId)}/topic`, {
      method: "POST",
      body: "{}",
    }),
  sendFriendMessage: (payload: {
    friend: string;
    cat?: string;
    text: string;
    threadId?: string;
    topicId?: string;
    agentId?: string;
  }) =>
    req<FriendSendResult>("/api/v1/friends/send", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  previewRouting: (topicId: string, content: string) =>
    req<RoutingDecision>(`/api/v1/topics/${encodeURIComponent(topicId)}/routing/preview`, {
      method: "POST",
      body: JSON.stringify({ content }),
    }),
  cancelTopic: (
    topicId: string,
    opts?: string | { agentId?: string; keepQueue?: boolean },
  ) => {
    const agentId = typeof opts === "string" ? opts : opts?.agentId ?? "";
    const keepQueue = typeof opts === "string" ? false : Boolean(opts?.keepQueue);
    return req<{ canceled: boolean; queue?: TopicQueueSnapshot }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/cancel`,
      {
        method: "POST",
        body: JSON.stringify({ agentId, keepQueue }),
      },
    );
  },

  // Persistent Topic Queue Control
  getTopicQueue: (topicId: string) =>
    req<TopicQueueSnapshot>(`/api/v1/topics/${encodeURIComponent(topicId)}/queue`),
  reorderTopicQueue: (topicId: string, expectedRevision: number, orderedIds: string[]) =>
    req<TopicQueueSnapshot>(`/api/v1/topics/${encodeURIComponent(topicId)}/queue/order`, {
      method: "PATCH",
      body: JSON.stringify({ expectedRevision, orderedIds }),
    }),
  setTopicQueuePaused: (topicId: string, paused: boolean, reason = "") =>
    req<TopicQueueSnapshot>(`/api/v1/topics/${encodeURIComponent(topicId)}/queue/pause`, {
      method: "PATCH",
      body: JSON.stringify({ paused, reason }),
    }),
  clearTopicQueue: (topicId: string) =>
    req<TopicQueueSnapshot>(`/api/v1/topics/${encodeURIComponent(topicId)}/queue`, {
      method: "DELETE",
    }),
  deleteTopicQueueEntry: (topicId: string, entryId: string, recall = false) =>
    req<DeleteQueueResult>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/queue/${encodeURIComponent(entryId)}${recall ? "?recall=1" : ""}`,
      { method: "DELETE" },
    ),
  dispatchTopicQueueEntry: (
    topicId: string,
    entryId: string,
    targets: DispatchTargetAction[],
  ) =>
    req<DispatchQueueResult>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/queue/${encodeURIComponent(entryId)}/dispatch`,
      {
        method: "POST",
        body: JSON.stringify({ targets }),
      },
    ),

  listIngressSources: () =>
    req<{ sources: IngressSource[] }>("/api/v1/ingress/sources").then((r) => r.sources),
  createIngressSource: (body: {
    id: string;
    name: string;
    hmacSecret?: string;
    defaultProjectId?: string;
    defaultTopicId?: string;
    defaultTargets?: string[];
    defaultMode?: EventMode;
    maxWakesPerHour?: number;
    enabled?: boolean;
  }) =>
    req<{ source: IngressSource; token: string }>("/api/v1/ingress/sources", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateIngressSource: (
    id: string,
    body: {
      name?: string;
      hmacSecret?: string;
      defaultProjectId?: string;
      defaultTopicId?: string;
      defaultTargets?: string[];
      defaultMode?: EventMode;
      maxWakesPerHour?: number;
      enabled?: boolean;
    },
  ) =>
    req<{ source: IngressSource }>(`/api/v1/ingress/sources/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }).then((r) => r.source),
  rotateIngressSourceToken: (id: string) =>
    req<{ source: IngressSource; token: string }>(
      `/api/v1/ingress/sources/${encodeURIComponent(id)}/rotate-token`,
      { method: "POST" },
    ),
  deleteIngressSource: (id: string) =>
    req<{ deleted: boolean }>(`/api/v1/ingress/sources/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  listHarnesses: (refresh = false) =>
    req<{ harnesses: DetectedHarness[] }>(
      `/api/v1/harnesses${refresh ? "?refresh=1" : ""}`,
    ).then((r) => r.harnesses),

  startHarnessLogin: (adapterId: string, method?: string) =>
    req<{ flow: LoginFlowSnapshot }>(
      `/api/v1/harnesses/${encodeURIComponent(adapterId)}/login`,
      {
        method: "POST",
        body: JSON.stringify(method ? { method } : {}),
      },
    ).then((r) => r.flow),

  getHarnessLogin: (flowId: string) =>
    req<{ flow: LoginFlowSnapshot }>(
      `/api/v1/harness-logins/${encodeURIComponent(flowId)}`,
    ).then((r) => r.flow),

  sendHarnessLoginInput: (flowId: string, text: string) =>
    req<{ flow: LoginFlowSnapshot }>(
      `/api/v1/harness-logins/${encodeURIComponent(flowId)}/input`,
      {
        method: "POST",
        body: JSON.stringify({ text }),
      },
    ).then((r) => r.flow),

  cancelHarnessLogin: (flowId: string) =>
    req<{ flow: LoginFlowSnapshot }>(
      `/api/v1/harness-logins/${encodeURIComponent(flowId)}`,
      { method: "DELETE" },
    ).then((r) => r.flow),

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

  // Multi-Account Vault
  listAccounts: (refresh = false, snapshot = false) =>
    req<AccountsSnapshot>(`/api/v1/accounts${snapshot ? "?snapshot=1" : refresh ? "?refresh=1" : ""}`),

  switchAccount: (id: string) =>
    req<{ account: AccountView; snapshot: AccountsSnapshot }>("/api/v1/accounts/switch", {
      method: "POST",
      body: JSON.stringify({ id }),
    }),

  startAddAccount: (adapter: string, alias?: string, method?: string) =>
    req<{ flow: LoginFlowSnapshot }>("/api/v1/accounts/add", {
      method: "POST",
      body: JSON.stringify({ adapter, alias: alias || "", method: method || "" }),
    }).then((r) => r.flow),

  addTokenAccount: (adapter: string, token: string, alias?: string) =>
    req<{ account: AccountView; snapshot: AccountsSnapshot }>("/api/v1/accounts/token", {
      method: "POST",
      body: JSON.stringify({ adapter, token, alias: alias || "" }),
    }),

  addClaudeSetupToken: (token: string, alias?: string) =>
    req<{ account: AccountView; snapshot: AccountsSnapshot }>("/api/v1/accounts/claude-token", {
      method: "POST",
      body: JSON.stringify({ token, alias: alias || "" }),
    }),

  importMagpieAccounts: () =>
    req<{ result: AccountsImportResult; snapshot: AccountsSnapshot }>(
      "/api/v1/accounts/import-magpie",
      { method: "POST" },
    ),

  rediscoverAccounts: (adapter?: string) =>
    req<{ result: AccountsImportResult; snapshot: AccountsSnapshot }>(
      "/api/v1/accounts/rediscover",
      {
        method: "POST",
        body: JSON.stringify({ adapter: adapter || "" }),
      },
    ),

  updateAccount: (id: string, patch: { alias?: string; inPool?: boolean }) =>
    req<{ account: AccountView; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    ),

  deleteAccount: (id: string) =>
    req<{ ok: boolean; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),

  refreshAccountQuota: (id: string) =>
    req<{ account: AccountView; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/${encodeURIComponent(id)}/refresh`,
      { method: "POST" },
    ),

  refreshAllAccountsQuota: () =>
    req<AccountsSnapshot>("/api/v1/accounts/refresh", { method: "POST" }),

  setAccountAutoSwitch: (adapter: string, enabled: boolean) =>
    req<{ autoSwitch: Record<string, boolean>; snapshot: AccountsSnapshot }>(
      "/api/v1/accounts/auto-switch",
      {
        method: "POST",
        body: JSON.stringify({ adapter, enabled }),
      },
    ),

  createAPIProvider: (body: {
    preset: string;
    name?: string;
    protocol?: string;
    baseUrl?: string;
    models?: string[];
    targets?: Record<string, boolean>;
    keyAlias?: string;
    apiKey: string;
  }) =>
    req<{ provider: APIProviderView; snapshot: AccountsSnapshot }>("/api/v1/accounts/providers", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  updateAPIProvider: (
    id: string,
    body: {
      name?: string;
      protocol?: string;
      baseUrl?: string;
      models?: string[];
      targets?: Record<string, boolean>;
    },
  ) =>
    req<{ provider: APIProviderView; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/providers/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      },
    ),

  getInbox: () => req<InboxSnapshot>("/api/v1/inbox"),

  listApprovals: (params?: { topicId?: string; status?: string; kind?: string; limit?: number }) => {
    const q = new URLSearchParams();
    if (params?.topicId) q.set("topicId", params.topicId);
    if (params?.status) q.set("status", params.status);
    if (params?.kind) q.set("kind", params.kind);
    if (params?.limit) q.set("limit", String(params.limit));
    const qs = q.toString();
    return req<{ approvals: Approval[] }>(`/api/v1/approvals${qs ? `?${qs}` : ""}`);
  },

  resolveApproval: (
    approvalId: string,
    body: { decision: "approve" | "reject" | "choose"; option?: string; reason?: string; decidedBy?: string },
  ) =>
    req<Approval>(`/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  cancelApproval: (approvalId: string, reason?: string) =>
    req<Approval>(`/api/v1/approvals/${encodeURIComponent(approvalId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ reason: reason ?? "" }),
    }),

  deleteAPIProvider: (id: string) =>
    req<{ ok: boolean; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/providers/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),

  addAPIProviderKey: (
    providerId: string,
    body: { alias?: string; apiKey: string; active?: boolean },
  ) =>
    req<{ provider: APIProviderView; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/providers/${encodeURIComponent(providerId)}/keys`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),

  updateAPIProviderKey: (
    providerId: string,
    keyId: string,
    body: { alias?: string; apiKey?: string; active?: boolean },
  ) =>
    req<{ provider: APIProviderView; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/providers/${encodeURIComponent(providerId)}/keys/${encodeURIComponent(keyId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      },
    ),

  deleteAPIProviderKey: (providerId: string, keyId: string) =>
    req<{ provider: APIProviderView; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/providers/${encodeURIComponent(providerId)}/keys/${encodeURIComponent(keyId)}`,
      { method: "DELETE" },
    ),

  probeAPIProviderKey: (providerId: string, keyId: string) =>
    req<{ provider: APIProviderView; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/providers/${encodeURIComponent(providerId)}/keys/${encodeURIComponent(keyId)}/probe`,
      { method: "POST" },
    ),

  retryTopicAgent: (topicId: string, agentId: string) =>
    req<{ ok: boolean }>(`/api/v1/topics/${encodeURIComponent(topicId)}/retry`, {
      method: "POST",
      body: JSON.stringify({ agentId }),
    }),

  search: (params: { q: string; projectId?: string; archived?: "only" | "exclude"; limit?: number }) => {
    const qs = new URLSearchParams();
    qs.set("q", params.q);
    if (params.projectId) qs.set("project_id", params.projectId);
    if (params.archived) qs.set("archived", params.archived);
    if (params.limit) qs.set("limit", String(params.limit));
    return req<SearchResult>(`/api/v1/search?${qs.toString()}`);
  },

  listDirs: (path?: string) =>
    req<DirListing>(`/api/v1/fs/dirs${path ? `?path=${encodeURIComponent(path)}` : ""}`),
  listTree: (path: string, includeHidden = false) =>
    req<TreeListing>(
      `/api/v1/fs/tree?path=${encodeURIComponent(path)}${includeHidden ? "&hidden=1" : ""}`,
    ),
  setTopicFSWatch: (topicId: string, clientId: string, paths: string[]) =>
    req<{ trees: Record<string, TreeListing> }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/fs-watch`,
      {
        method: "PUT",
        body: JSON.stringify({ clientId, paths }),
      },
    ).then((r) => r.trees),
  createTopicFS: (
    topicId: string,
    body: { parentPath: string; name: string; isDir: boolean },
  ) =>
    req<{ entry: TreeEntry; relPath: string }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/fs/create`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  searchTopicFS: (topicId: string, query: string, includeHidden = false, rootPath?: string) => {
    const qs = new URLSearchParams();
    qs.set("q", query);
    if (includeHidden) qs.set("hidden", "1");
    if (rootPath) qs.set("root", rootPath);
    return req<{ results: FSSearchHit[]; truncated?: boolean }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/fs/search?${qs.toString()}`,
    );
  },
  getTopicWorktrees: (topicId: string) =>
    req<{ repos: ProjectWorktrees[] }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/worktrees`,
    ).then((r) => r.repos),
  removeTopicWorktrees: (
    topicId: string,
    body: { projectId?: string; path?: string; paths?: string[] },
  ) =>
    req<RemoveWorktreesResult>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/worktrees/remove`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  getTopicGitStatus: (topicId: string) =>
    req<{ repos: GitRepoStatus[] }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/git/status`,
    ).then((r) => r.repos),
  getTopicGitDiff: (topicId: string, repoPath: string, relPath: string) => {
    const qs = new URLSearchParams();
    qs.set("repo", repoPath);
    qs.set("path", relPath);
    return req<GitDiffResult>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/git/diff?${qs.toString()}`,
    );
  },
  pickFolder: () =>
    req<PickFolderResult>("/api/v1/fs/pick", { method: "POST" }),
  pickFiles: () =>
    req<PickFilesResult>("/api/v1/fs/pick-files", { method: "POST" }),
  readClipboardPaths: () =>
    req<ReadClipboardPathsResult>("/api/v1/fs/clipboard-paths"),
  resolveToolImage: (src: string, original = "") =>
    req<{ path: string }>(src + "?" + new URLSearchParams({ resolve: "1", original })),
  getTopicFile: (topicId: string, path: string, opts?: { start?: number; end?: number }) => {
    const qs = new URLSearchParams();
    qs.set("path", path);
    if (opts?.start && opts.start > 0) qs.set("start", String(opts.start));
    if (opts?.end && opts.end > 0) qs.set("end", String(opts.end));
    return req<TopicFilePreview>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/file?${qs.toString()}`,
    );
  },
  revealTopicFile: (topicId: string, path: string) =>
    req<{ ok: boolean; path: string; os?: string }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/file/reveal`,
      {
        method: "POST",
        body: JSON.stringify({ path }),
      },
    ),
  openTopicFileDefault: (topicId: string, path: string) =>
    req<{ ok: boolean; path: string; os?: string }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/file/open`,
      {
        method: "POST",
        body: JSON.stringify({ path }),
      },
    ),
  openExternalURL: (url: string) =>
    req<{ ok: boolean; url: string; os?: string }>("/api/v1/local/open-url", {
      method: "POST",
      body: JSON.stringify({ url }),
    }),

  // Works (global versioned deliverable library)
  listWorks: (opts?: { topicId?: string; kind?: WorkKind | ""; q?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (opts?.topicId) qs.set("topicId", opts.topicId);
    if (opts?.kind) qs.set("kind", opts.kind);
    if (opts?.q) qs.set("q", opts.q);
    if (opts?.limit && opts.limit > 0) qs.set("limit", String(opts.limit));
    const tail = qs.toString() ? `?${qs.toString()}` : "";
    return req<{ works: Work[] }>(`/api/v1/works${tail}`);
  },
  getWork: (idOrSlug: string, hostId?: string) =>
    req<Work>(`/api/v1/works/${encodeURIComponent(idOrSlug)}`, undefined, hostId),
  updateWorkTitle: (id: string, title: string) =>
    req<Work>(`/api/v1/works/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    }),
  deleteWork: (id: string) =>
    req<{ deleted: boolean; id: string }>(`/api/v1/works/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  downloadWorkVersion: (workId: string, version: number) =>
    req<WorkDownloadResult>(
      `/api/v1/works/${encodeURIComponent(workId)}/versions/${version}/download`,
      { method: "POST" },
    ),
  revealWorkDownload: (workId: string, version: number, index: number) =>
    req<{ ok: boolean }>(
      `/api/v1/works/${encodeURIComponent(workId)}/versions/${version}/download/reveal`,
      { method: "POST", body: JSON.stringify({ index }) },
    ),

  // Library (Instructions, Skills, MCP & Project-level Overrides)
  getLibrary: () => req<LibraryViewData>("/api/v1/library"),
  syncLibrary: () => req<LibraryMutationResponse>("/api/v1/library/sync", { method: "POST" }),
  importMagpieLibrary: (body: { sourceDir?: string; dryRun?: boolean; takeover?: boolean }) =>
    req<{ result: LibraryImportMagpieResult; view: LibraryViewData }>(
      "/api/v1/library/import-magpie",
      { method: "POST", body: JSON.stringify(body) },
    ),
  setLibraryInstrAgents: (agents: string[]) =>
    req<LibraryMutationResponse>("/api/v1/library/instructions/agents", {
      method: "PUT",
      body: JSON.stringify({ agents }),
    }),
  createLibraryInstrSet: (body: { name: string; text: string; agents?: string[]; on?: boolean }) =>
    req<LibraryMutationResponse & { set: LibraryInstrSet }>("/api/v1/library/instructions/sets", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateLibraryInstrSet: (
    id: string,
    body: { name?: string; text?: string; on?: boolean; agents?: string[]; picked?: boolean },
  ) =>
    req<LibraryMutationResponse>(`/api/v1/library/instructions/sets/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteLibraryInstrSet: (id: string) =>
    req<LibraryMutationResponse>(`/api/v1/library/instructions/sets/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  restoreLibraryBuiltinInstrSet: (id: string) =>
    req<LibraryMutationResponse & { set: LibraryInstrSet }>(
      `/api/v1/library/instructions/presets/${encodeURIComponent(id)}/restore`,
      { method: "POST" },
    ),
  upsertLibraryMCP: (srv: LibraryMCPServer) =>
    req<LibraryMutationResponse>("/api/v1/library/mcp", {
      method: "POST",
      body: JSON.stringify(srv),
    }),
  setLibraryMCPAgents: (name: string, agents: string[], allAgents = false) =>
    req<LibraryMutationResponse>(`/api/v1/library/mcp/${encodeURIComponent(name)}/agents`, {
      method: "POST",
      body: JSON.stringify({ agents, allAgents }),
    }),
  toggleLibraryMCP: (name: string, enabled: boolean) =>
    req<LibraryMutationResponse>(`/api/v1/library/mcp/${encodeURIComponent(name)}/toggle`, {
      method: "POST",
      body: JSON.stringify({ enabled }),
    }),
  deleteLibraryMCP: (name: string) =>
    req<LibraryMutationResponse>(`/api/v1/library/mcp/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),
  setLibraryMCPRouter: (enabled: boolean) =>
    req<LibraryMutationResponse>("/api/v1/library/mcp/router", {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }),
  setLibraryMCPRouteMode: (name: string, routeMode: "router" | "direct") =>
    req<LibraryMutationResponse>(`/api/v1/library/mcp/${encodeURIComponent(name)}/route`, {
      method: "PUT",
      body: JSON.stringify({ routeMode }),
    }),
  setLibraryMCPRouterAgentMode: (agentId: string, mode: "ondemand" | "passthrough" | "direct" | "") =>
    req<LibraryMutationResponse>(`/api/v1/library/mcp/router/agents/${encodeURIComponent(agentId)}`, {
      method: "PUT",
      body: JSON.stringify({ mode }),
    }),
  resetLibraryMCPRouterAgents: () =>
    req<LibraryMutationResponse>("/api/v1/library/mcp/router/agents/reset", {
      method: "POST",
    }),
  refreshLibraryMCPRouter: () =>
    req<{ view: LibraryViewData }>("/api/v1/library/mcp/router/refresh", {
      method: "POST",
    }),
  importLibrarySkills: (source: string, agents: string[], allAgents = false) =>
    req<LibraryMutationResponse & { imported: LibrarySkill[] }>("/api/v1/library/skills/import", {
      method: "POST",
      body: JSON.stringify({ source, agents, allAgents }),
    }),
  setLibrarySkillAgents: (name: string, agents: string[], allAgents = false) =>
    req<LibraryMutationResponse>(`/api/v1/library/skills/${encodeURIComponent(name)}/agents`, {
      method: "POST",
      body: JSON.stringify({ agents, allAgents }),
    }),
  setLibrarySkillMode: (mode: "link" | "copy") =>
    req<LibraryMutationResponse>("/api/v1/library/skills/mode", {
      method: "PUT",
      body: JSON.stringify({ mode }),
    }),
  deleteLibrarySkill: (name: string) =>
    req<LibraryMutationResponse>(`/api/v1/library/skills/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),
  getLibrarySkillContent: (name: string) =>
    req<{ name: string; content: string }>(
      `/api/v1/library/skills/${encodeURIComponent(name)}/content`,
    ),
  addLibraryProject: (dir: string) =>
    req<LibraryMutationResponse>("/api/v1/library/projects", {
      method: "POST",
      body: JSON.stringify({ dir }),
    }),
  deleteLibraryProject: (dir: string) =>
    req<LibraryMutationResponse>(`/api/v1/library/projects?dir=${encodeURIComponent(dir)}`, {
      method: "DELETE",
    }),
  setLibraryProjectInstr: (dir: string, instr: string, agents: string[]) =>
    req<LibraryMutationResponse>("/api/v1/library/projects/instructions", {
      method: "PUT",
      body: JSON.stringify({ dir, instr, agents }),
    }),
  setLibraryProjectSkill: (dir: string, skill: string, agents: string[]) =>
    req<LibraryMutationResponse>("/api/v1/library/projects/skills", {
      method: "PUT",
      body: JSON.stringify({ dir, skill, agents }),
    }),
  setLibraryProjectMCP: (dir: string, server: string, agents: string[]) =>
    req<LibraryMutationResponse>("/api/v1/library/projects/mcp", {
      method: "PUT",
      body: JSON.stringify({ dir, server, agents }),
    }),

  // Built-in Clowder Browser MCP & Chrome extension
  getBrowserStatus: () => req<BrowserStatus>("/api/v1/browser/status"),
  installBrowserExtension: () =>
    req<BrowserStatus>("/api/v1/browser/install", { method: "POST", body: JSON.stringify({}) }),
  cleanBrowserTabs: () =>
    req<{ closed: number; status: BrowserStatus }>("/api/v1/browser/clean", { method: "POST" }),
  updateBrowserConfig: (cfg: { idleTimeoutSec: number; maxTabsPerSession: number }) =>
    req<BrowserStatus>("/api/v1/browser/config", {
      method: "PUT",
      body: JSON.stringify(cfg),
    }),
  enableBrowserMCP: (
    openGuide = true,
    opts?: { browserId?: string; browserHint?: string },
  ) =>
    req<
      LibraryMutationResponse & {
        status: BrowserStatus;
        launchedChrome?: boolean;
        openResult?: BrowserOpenResult;
      }
    >("/api/v1/browser/enable-mcp", {
      method: "POST",
      body: JSON.stringify({ openGuide, ...(opts ?? {}) }),
    }),
  uninstallBrowserMCP: (opts: {
    removeFolder: boolean;
    openChrome: boolean;
    browserId?: string;
    browserHint?: string;
  }) =>
    req<
      LibraryMutationResponse & {
        status: BrowserStatus;
        closedTabs: number;
        folderRemoved: boolean;
        launchedChrome: boolean;
        openResult?: BrowserOpenResult;
      }
    >("/api/v1/browser/uninstall", {
      method: "POST",
      body: JSON.stringify(opts),
    }),
  openBrowserChrome: (opts: {
    focusExtension?: boolean;
    revealFolder?: boolean;
    openBrowser?: boolean;
    activateOnFallback?: boolean;
    browserId?: string;
    browserHint?: string;
  }) =>
    req<{ ok: boolean; status: BrowserStatus; openResult?: BrowserOpenResult }>(
      "/api/v1/browser/open-chrome",
      {
        method: "POST",
        body: JSON.stringify(opts),
      },
    ),

  // Built-in Clowder Web Search MCP (keyless Codex + Context.dev / You.com)
  getWebSearchStatus: () => req<WebSearchStatus>("/api/v1/web-search/status"),
  updateWebSearchConfig: (cfg: WebSearchConfig) =>
    req<WebSearchStatus>("/api/v1/web-search/config", {
      method: "PUT",
      body: JSON.stringify(cfg),
    }),
  testWebSearch: (query: string, count = 3, sourceId?: string) =>
    req<WebSearchTestResult>("/api/v1/web-search/test", {
      method: "POST",
      body: JSON.stringify({ query, count, ...(sourceId ? { sourceId } : {}) }),
    }),
  enableWebSearchMCP: () =>
    req<LibraryMutationResponse & { status: WebSearchStatus }>("/api/v1/web-search/enable-mcp", {
      method: "POST",
    }),
  uninstallWebSearchMCP: (resetConfig = false) =>
    req<LibraryMutationResponse & { status: WebSearchStatus }>("/api/v1/web-search/uninstall", {
      method: "POST",
      body: JSON.stringify({ resetConfig }),
    }),

  // Built-in Clowder Memory
  getMemoryStatus: () => req<MemoryStatus>("/api/v1/memory/status"),
  updateMemoryConfig: (cfg: MemoryConfig) =>
    req<MemoryStatus>("/api/v1/memory/config", { method: "PUT", body: JSON.stringify(cfg) }),
  setMemoryMCP: (enabled: boolean) =>
    req<LibraryMutationResponse>("/api/v1/memory/mcp", {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }),
  setArtifactsMCP: (enabled: boolean) =>
    req<LibraryMutationResponse>("/api/v1/artifacts/mcp", {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }),
  listMemoryItems: (q?: string, scope?: MemoryScope | "") => {
    const params = new URLSearchParams(), query = (q ?? "").trim();
    if (query) params.set("q", query);
    if (scope) params.set("scope", scope);
    return req<MemoryItemsResponse>(`/api/v1/memory/items${params.size ? `?${params}` : ""}`);
  },
  createMemoryItem: (body: MemoryCreateRequest) =>
    req<{ ok: boolean }>("/api/v1/memory/items", { method: "POST", body: JSON.stringify(body) }),
  updateMemoryItem: (id: string, body: { text: string; kind: MemoryKind }) =>
    req<{ ok: boolean }>(`/api/v1/memory/items/${encodeURIComponent(id)}`,
      { method: "PUT", body: JSON.stringify(body) }),
  deleteMemoryItem: (id: string) =>
    req<{ ok: boolean }>(`/api/v1/memory/items/${encodeURIComponent(id)}`, { method: "DELETE" }),
  listMemoryDreams: () => req<MemoryDreamsResponse>("/api/v1/memory/dreams"),
  runMemoryDream: () => req<{ ok: boolean }>("/api/v1/memory/dreams", { method: "POST" }),
  rollbackMemoryDream: (id: string) =>
    req<{ ok: boolean }>(`/api/v1/memory/dreams/${encodeURIComponent(id)}/rollback`, { method: "POST" }),

  // Usage & Quotas
  getUsageSummary: (opts: { period?: string; from?: string; to?: string; tz?: string }) => {
    const qs = new URLSearchParams();
    if (opts.period) qs.set("period", opts.period);
    if (opts.from) qs.set("from", opts.from);
    if (opts.to) qs.set("to", opts.to);
    if (opts.tz) qs.set("tz", opts.tz);
    return req<UsageSummaryResponse>(`/api/v1/usage/summary?${qs.toString()}`);
  },
  getUsageRequests: (opts: {
    period?: string;
    from?: string;
    to?: string;
    tz?: string;
    agentId?: string;
    model?: string;
    projectId?: string;
    topicId?: string;
    status?: string;
    day?: string;
    q?: string;
    splitBy?: string;
    offset?: number;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts)) {
      if (v !== undefined && v !== null && String(v) !== "") qs.set(k, String(v));
    }
    return req<UsageLedgerResponse>(`/api/v1/usage/requests?${qs.toString()}`);
  },
  getUsageHeatmap: (opts: {
    tz?: string;
    agentId?: string;
    model?: string;
    projectId?: string;
    status?: string;
  }) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts)) {
      if (v !== undefined && v !== null && String(v) !== "") qs.set(k, String(v));
    }
    return req<UsageHeatmapResponse>(`/api/v1/usage/heatmap?${qs.toString()}`);
  },
  getUsageQuotas: (opts?: { refresh?: boolean; provider?: string; accountId?: string; days?: number }) => {
    const qs = new URLSearchParams();
    if (opts?.refresh) qs.set("refresh", "1");
    if (opts?.provider) qs.set("provider", opts.provider);
    if (opts?.accountId) qs.set("accountId", opts.accountId);
    if (opts?.days !== undefined) qs.set("days", String(opts.days));
    const tail = qs.toString() ? `?${qs.toString()}` : "";
    return req<UsageQuotasResponse>(`/api/v1/usage/quotas${tail}`);
  },
  refreshUsageQuotas: (opts?: { provider?: string; accountId?: string; days?: number }) => {
    const qs = new URLSearchParams();
    if (opts?.provider) qs.set("provider", opts.provider);
    if (opts?.accountId) qs.set("accountId", opts.accountId);
    if (opts?.days !== undefined) qs.set("days", String(opts.days));
    const tail = qs.toString() ? `?${qs.toString()}` : "";
    return req<UsageQuotasResponse>(`/api/v1/usage/quotas/refresh${tail}`, { method: "POST" });
  },
  getUsageSettings: () => req<UsageSettings>("/api/v1/usage/settings"),
  saveUsageSettings: (cfg: UsageSettings) =>
    req<UsageSettings>("/api/v1/usage/settings", {
      method: "PUT",
      body: JSON.stringify(cfg),
    }),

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

export interface DetectedBrowserInfo {
  id: string;
  name: string;
  extensionsUrl: string;
  running: boolean;
  isDefault: boolean;
}

export interface BrowserOpenResult {
  browserId?: string;
  browserName?: string;
  extensionsUrl?: string;
  openedExtensionsPage: boolean;
  activatedBrowser: boolean;
  copiedUrl: boolean;
  revealedFolder: boolean;
  fallbackReason?: string;
}

export interface BrowserStatus {
  connected: boolean;
  browsers: {
    id: string;
    browser: string;
    version: string;
    managedCount: number;
    connectedAt: string;
  }[];
  detectedBrowsers?: DetectedBrowserInfo[];
  managedCount: number;
  activeSessions: number;
  extensionId: string;
  extensionVersion: string;
  extensionDir: string;
  extensionWritten: boolean;
  config: {
    idleTimeoutSec: number;
    maxTabsPerSession: number;
  };
  binPath: string;
  serverUrl: string;
}

export interface WebSearchAPIItem {
  id?: string;
  vendor: string;
  key?: string;
  url?: string;
  off?: boolean;
}

export interface WebSearchConfig {
  defaultCount: number;
  codexEnabled: boolean;
  contextDevEnabled: boolean;
  youFreeEnabled: boolean;
  apis: WebSearchAPIItem[];
  order?: string[];
}

export interface WebSearchStatus {
  ready: boolean;
  activeBackend: string;
  backends: string[];
  codexDetected: boolean;
  codexAccount?: string;
  config: WebSearchConfig;
  binPath: string;
}

export interface WebSearchTestResult {
  query: string;
  source: string;
  elapsedMs: number;
  results: { title: string; url: string; snippet: string }[];
}

export type MemoryScope = "global" | "project" | "agent";
export type MemoryKind =
  | "profile" | "preference" | "rule" | "reference"
  | "fact" | "procedure" | "episode";

export interface MemoryConfig {
  enabled: boolean;
  dreamEnabled: boolean;
  dreamIntervalMinutes: number;
  agentId: string;
}

export interface MemoryStatus { config: MemoryConfig; }

export interface MemoryItem { id: string; scope: string; kind: string; text: string; projectId: string; agentId: string; updatedAt: string; }

export interface MemoryCreateRequest { text: string; kind: MemoryKind; scope: MemoryScope; projectId: string; agentId: string; }

export interface MemoryItemsResponse { items: MemoryItem[]; }

export interface MemoryDreamRun { id: string; createdAt: string; summary: string; rolledBack: boolean; }

export interface MemoryDreamsResponse { runs: MemoryDreamRun[]; }

export interface LibraryTargetInfo {
  appliedMcp?: string[];
  id: string;
  name: string;
  iconUrl?: string;
  installed: boolean;
  instructionsPath?: string;
  overridePath?: string;
  overrideExists?: boolean;
  mcpPath?: string;
  mcpFormat?: string;
  skillsDir?: string;
  sameAs?: string[];
  projectInstr?: string;
  projectSkills?: string;
  projectMcp?: string;
  canInstructions: boolean;
  canMcp: boolean;
  canSkills: boolean;
  ownInstrLines?: number;
  managedInstr?: boolean;
}

export interface LibraryInstrSet {
  id: string;
  name: string;
  on: boolean;
  agents: string[];
  picked: boolean;
  text: string;
  lines: number;
  builtin?: boolean;
}

export interface LibraryBuiltinInstrTemplate {
  id: string;
  name: string;
  summary: string;
  defaultText: string;
}

export interface LibraryMCPServer {
  allAgents?: boolean;
  name: string;
  transport: "stdio" | "http" | "sse" | string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  agents: string[];
  startupTimeout?: number;
  callTimeout?: number;
  local?: boolean;
  disabled?: boolean;
  pausedAgents?: string[];
  note?: string;
  routeMode?: "router" | "direct" | string;
}

export interface LibraryMCPRouterServerInfo {
  toolCount: number;
  status?: "ready" | "error" | "idle" | string;
  lastError?: string;
  updatedAt?: string;
}

export interface LibraryMCPRouterView {
  enabled: boolean;
  entryName: string;
  agents?: Record<string, "ondemand" | "passthrough" | "direct" | string>;
  nativeLazy?: Record<string, boolean>;
  serverTools?: Record<string, LibraryMCPRouterServerInfo>;
}

export interface LibraryDiscoveredMCP {
  name: string;
  agentId: string;
  agentName: string;
  transport: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface LibrarySkill {
  allAgents?: boolean;
  name: string;
  description: string;
  agents: string[];
  source?: string;
  path: string;
  hasSkillMd: boolean;
  updatedAt?: string;
}

export interface LibraryProject {
  dir: string;
  name: string;
  exists: boolean;
  inGit: boolean;
  copy?: boolean;
  instr: string;
  instrAgents: string[];
  skills: Record<string, string[]>;
  servers: Record<string, string[]>;
  placedCount: number;
}

export interface LibraryProblem {
  scope: string;
  kind: string;
  item?: string;
  error: string;
}

export interface LibrarySyncResult {
  syncedAt: string;
  changed: number;
  problems?: LibraryProblem[];
}

export interface LibraryViewData {
  dir: string;
  skillMode: "link" | "copy" | string;
  targets: LibraryTargetInfo[];
  instrAgents: string[];
  instrExtras?: Record<string, string>;
  instrSets: LibraryInstrSet[];
  builtinInstrTemplates?: LibraryBuiltinInstrTemplate[];
  mcp: LibraryMCPServer[];
  mcpRouter?: LibraryMCPRouterView;
  discoveredMcp?: LibraryDiscoveredMCP[];
  skills: LibrarySkill[];
  projects: LibraryProject[];
  magpieDir?: string;
  magpieDetected: boolean;
  problems?: LibraryProblem[];
}

export interface LibraryMutationResponse {
  sync: LibrarySyncResult;
  view: LibraryViewData;
}

export interface LibraryImportMagpieResult {
  sourceDir: string;
  dryRun: boolean;
  setsImported: number;
  mcpImported: number;
  skillsImported: number;
  projectsImported: number;
  skipped?: string[];
  sync?: LibrarySyncResult;
}


export function usageRequestsCsvUrl(opts: {
  period?: string;
  from?: string;
  to?: string;
  tz?: string;
  agentId?: string;
  model?: string;
  projectId?: string;
  status?: string;
  day?: string;
  q?: string;
}): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(opts)) {
    if (v !== undefined && v !== null && String(v) !== "") qs.set(k, String(v));
  }
  return `/api/v1/usage/requests.csv?${qs.toString()}`;
}

export interface UsageModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  display?: string;
  source?: string;
}

export interface UsageSettings {
  currency: "USD" | "CNY";
  usdToCny: number;
  customPrices: Record<string, UsageModelPrice>;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  calls: number;
  errors: number;
  toolCalls: number;
  costUsd: number;
  durationMs: number;
  medianTps: number;
  medianTtftMs: number;
  speedSamples: number;
}

export interface UsageBucket {
  key: string;
  label: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  calls: number;
  errors: number;
  costUsd: number;
}

export interface UsageAgentGroup {
  agentId: string;
  name: string;
  avatar?: string;
  color?: string;
  adapter?: string;
  totals: UsageTotals;
  lastActiveAt?: string;
}

export interface UsageModelGroup {
  model: string;
  displayName?: string;
  adapter?: string;
  price?: UsageModelPrice;
  priceSource: string;
  totals: UsageTotals;
}

export interface UsageProjectGroup {
  projectId: string;
  name: string;
  totals: UsageTotals;
}

export interface UsageTopicGroup {
  topicId: string;
  title: string;
  projectId?: string;
  projectName?: string;
  totals: UsageTotals;
  lastActiveAt?: string;
}

export interface UsageHourBucket {
  hour: number;
  calls: number;
  tokens: number;
  costUsd: number;
}

export interface UsageSpeedRow {
  model: string;
  displayName?: string;
  adapter?: string;
  samples: number;
  medianTps: number;
  medianTtftMs: number;
  avgOutput: number;
}

export interface UsageSummaryResponse {
  period: string;
  hourly: boolean;
  currency: "USD" | "CNY";
  usdToCny: number;
  totals: UsageTotals;
  activeTopics: number;
  buckets: UsageBucket[];
  byAgent: UsageAgentGroup[];
  byModel: UsageModelGroup[];
  byProject: UsageProjectGroup[];
  byTopic: UsageTopicGroup[];
  byHour: UsageHourBucket[];
  speeds: UsageSpeedRow[];
  unpricedModels: string[];
}

export interface UsageLedgerRow {
  messageId: string;
  topicId: string;
  topicTitle: string;
  channel: string;
  agentId: string;
  agentName: string;
  agentAvatar?: string;
  agentColor?: string;
  adapter?: string;
  model: string;
  projectId?: string;
  projectName?: string;
  status: string;
  errorText?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number;
  priceSource: string;
  durationMs: number;
  ttftMs: number;
  tps: number;
  toolCalls: number;
  createdAt: string;
}

export interface UsageSplitSeries {
  key: string;
  label: string;
  color?: string;
  total: number;
  tokens: number;
  calls: number;
  costUsd: number;
  values: number[];
  costs: number[];
  counts: number[];
}

export interface UsageFilterOption {
  id: string;
  label: string;
  count: number;
}

export interface UsageLedgerResponse {
  period: string;
  hourly: boolean;
  currency: "USD" | "CNY";
  usdToCny: number;
  totals: UsageTotals;
  totalRows: number;
  offset: number;
  limit: number;
  rows: UsageLedgerRow[];
  buckets: UsageBucket[];
  splitBy: string;
  series: UsageSplitSeries[];
  speeds: UsageSpeedRow[];
  agents: UsageFilterOption[];
  models: UsageFilterOption[];
  projects: UsageFilterOption[];
}

export interface UsageHeatmapDay {
  date: string;
  tokens: number;
  calls: number;
  costUsd: number;
}

export interface UsageHeatmapResponse {
  startDate: string;
  endDate: string;
  days: UsageHeatmapDay[];
  maxTokens: number;
  maxCalls: number;
  maxCost: number;
}

export interface UsageQuotaPoint {
  at: string;
  usedPercent: number;
}

export interface UsageQuotaWindow {
  name: string;
  group?: string;
  usedPercent: number;
  spanSeconds?: number;
  resetsAt?: string;
  display?: string;
  history?: UsageQuotaPoint[];
}

export interface UsageQuotaCard {
  provider: string;
  name: string;
  accountId?: string;
  account?: string;
  alias?: string;
  active?: boolean;
  plan?: string;
  balance?: string;
  until?: string;
  windows: UsageQuotaWindow[];
  readAt?: string;
  error?: string;
  lapsed?: boolean;
  held?: boolean;
}

export interface UsageQuotasResponse {
  cards: UsageQuotaCard[];
  days: number;
  fetchedAt: string;
  refreshing?: boolean;
}

export function workVersionRawUrl(workId: string, version: number, download = false): string {
  const base = `/api/v1/works/${encodeURIComponent(workId)}/versions/${version}/raw`;
  return download ? `${base}?download=1` : base;
}

// raw 响应带 immutable 缓存，HTML 预览用固定参数区分旧 CSP 缓存。
export function workHTMLPreviewUrl(workId: string, version: number): string {
  return `${workVersionRawUrl(workId, version)}?csp=2`;
}

export type DeliveryMode = "auto" | "queue" | "steer" | "interrupt";
export type QueueSourceType = "user" | "event" | "schedule" | "handoff" | "system";
export type DispatchTargetMode = "now" | "steer" | "interrupt" | "keep";

export interface QueueEntry {
  id: string;
  topicId: string;
  sourceType: QueueSourceType;
  sourceMessageId?: string;
  senderName?: string;
  content: string;
  attachments?: Attachment[];
  pendingTargets: string[];
  mode?: string;
  critique?: boolean;
  handoffGoal?: string;
  routingNote?: string;
  hopDepth?: number;
  thenNotify?: string;
  priority: number;
  manualPosition?: number;
  createdAt: string;
  canRecall: boolean;
}

export interface TopicQueueSnapshot {
  topicId: string;
  revision: number;
  paused: boolean;
  pauseReason?: string;
  items: QueueEntry[];
  activeAgentIds: string[];
  steerableAgents?: Record<string, boolean>;
}

export interface DispatchTargetAction {
  agentId: string;
  mode: DispatchTargetMode;
}

export interface DispatchQueueResult {
  queue: TopicQueueSnapshot;
  message?: Message;
  steeredAgentIds?: string[];
  interruptedAgentIds?: string[];
  startedAgentIds?: string[];
  skippedAgentIds?: string[];
}

export interface DeleteQueueResult {
  queue: TopicQueueSnapshot;
  recalled?: {
    content: string;
    attachments?: Attachment[];
  };
}

export interface TopicSSEHandlers {
  onReady?: () => void;
  onMessageCreated?: (m: Message) => void;
  onDelta?: (d: {
    messageId: string;
    agentId: string;
    kind: "text" | "thinking";
    text: string;
    stepId?: string;
    rev?: number;
    timestamp?: string;
  }) => void;
  onToolEvent?: (d: { messageId: string; agentId: string; event: ToolEvent; rev?: number }) => void;
  onToolProgress?: (d: {
    messageId: string;
    agentId: string;
    toolUseId: string;
    output: string;
    rev?: number;
    timestamp?: string;
  }) => void;
  onMessageWorksUpdated?: (d: { messageId: string; workRefs: WorkCardRef[] }) => void;
  onMessageUsageUpdated?: (d: { messageId: string; usage: Usage }) => void;
  onMessageDone?: (m: Message) => void;
  onMessageDeleted?: (d: { messageId: string }) => void;
  onTopicUpdated?: (t: Topic) => void;
  onTopicDeleted?: (d: { topicId: string }) => void;
  onAgentStatus?: (d: {
    agentId: string;
    status: "working" | "idle";
    messageId?: string;
    startedAt?: string;
    lastEventAt?: string;
  }) => void;
  onQueueUpdated?: (q: TopicQueueSnapshot) => void;
  onApprovalUpdated?: (a: Approval) => void;
  onAuthRequired?: (d: AuthRequiredEvent) => void;
  onFSTreeUpdated?: (listing: TreeListing) => void;
  onReconnect?: () => void;
}

export function subscribeTopicEvents(
  topicId: string,
  h: TopicSSEHandlers,
  clientId?: string,
): () => void {
  const qs = clientId ? `?clientId=${encodeURIComponent(clientId)}` : "";
  const streamPath = `/api/v1/topics/${encodeURIComponent(topicId)}/events${qs}`;
  let openedOnce = false;

  const dispatchEvent = (eventName: string, rawData: string) => {
    if (eventName === "ready") {
      if (openedOnce) h.onReconnect?.();
      else h.onReady?.();
      openedOnce = true;
      return;
    }
    let val: unknown;
    try {
      val = JSON.parse(rawData);
    } catch {
      return;
    }
    switch (eventName) {
      case "message_created":
        h.onMessageCreated?.(val as Message);
        break;
      case "delta":
        h.onDelta?.(val as Parameters<NonNullable<TopicSSEHandlers["onDelta"]>>[0]);
        break;
      case "tool_event":
        h.onToolEvent?.(val as Parameters<NonNullable<TopicSSEHandlers["onToolEvent"]>>[0]);
        break;
      case "tool_progress":
        h.onToolProgress?.(val as Parameters<NonNullable<TopicSSEHandlers["onToolProgress"]>>[0]);
        break;
      case "message_works_updated":
        h.onMessageWorksUpdated?.(
          val as Parameters<NonNullable<TopicSSEHandlers["onMessageWorksUpdated"]>>[0],
        );
        break;
      case "message_usage_updated":
        h.onMessageUsageUpdated?.(
          val as Parameters<NonNullable<TopicSSEHandlers["onMessageUsageUpdated"]>>[0],
        );
        break;
      case "message_done":
        h.onMessageDone?.(val as Message);
        break;
      case "message_deleted":
        h.onMessageDeleted?.(val as { messageId: string });
        break;
      case "topic_updated":
        h.onTopicUpdated?.(val as Topic);
        break;
      case "topic_deleted":
        h.onTopicDeleted?.(val as { topicId: string });
        break;
      case "agent_status":
        h.onAgentStatus?.(val as Parameters<NonNullable<TopicSSEHandlers["onAgentStatus"]>>[0]);
        break;
      case "queue_updated":
        h.onQueueUpdated?.(val as TopicQueueSnapshot);
        break;
      case "approval_updated":
        h.onApprovalUpdated?.(val as Approval);
        break;
      case "auth_required":
        h.onAuthRequired?.(val as AuthRequiredEvent);
        break;
      case "fs_tree_updated":
        h.onFSTreeUpdated?.(val as TreeListing);
        break;
    }
  };

  if (relayClient.isRemoteMode()) {
    return relayClient.openSSE(streamPath, dispatchEvent);
  }

  const es = new EventSource(streamPath);
  const events = [
    "ready",
    "message_created",
    "delta",
    "tool_event",
    "tool_progress",
    "message_works_updated",
    "message_usage_updated",
    "message_done",
    "message_deleted",
    "topic_updated",
    "topic_deleted",
    "agent_status",
    "queue_updated",
    "approval_updated",
    "auth_required",
    "fs_tree_updated",
  ];
  for (const name of events) {
    es.addEventListener(name, (e) => {
      dispatchEvent(name, (e as MessageEvent).data ?? "");
    });
  }

  return () => es.close();
}

export interface GlobalSSEHandlers {
  onReady?: () => void;
  onTopicUpdated?: (t: Topic) => void;
  onTopicsReordered?: (d: { topics: Topic[] }) => void;
  onTopicDeleted?: (d: { topicId: string }) => void;
  onWorkPublished?: (w: Work) => void;
  onWorkUpdated?: (w: Work) => void;
  onWorkDeleted?: (d: { id: string; slug?: string; topicId?: string }) => void;
  onCommonsChanged?: (d: { updatedAt: string }) => void;
  onSchedulesChanged?: (d: { updatedAt: string }) => void;
  onCompanionUpdated?: (snap: CompanionSnapshot) => void;
  onApprovalUpdated?: (a: Approval) => void;
  onGroupsChanged?: (d: GroupResult) => void;
  onAgentsChanged?: (d: { agents?: Agent[] }) => void;
  onUIStyleChanged?: (d: UIStyleSnapshot) => void;
  onAutoCheck?: (enabled: boolean) => void;
  onUpdateChannel?: (channel: UpdateChannel) => void;
  onUpdateState?: (st: UpdateStatus) => void;
  onLibraryChanged?: (event: { targets: string[] | null; problems: number }) => void;
  onCLIUpdateState?: (snap: CLIUpdateSnapshot) => void;
  onCLIUpdateAutoCheck?: (enabled: boolean) => void;
  onStorageScanUpdated?: (snapshot: StorageSnapshot) => void;
  onUsageQuotasUpdated?: (q: UsageQuotasResponse) => void;
  onPluginsUpdated?: (d: { plugins: PluginInfo[]; presets?: CatCafePreset[] }) => void;
  onRelayStatusUpdated?: (st: RelayStatusView) => void;
  onRelayClientPaired?: (c: RelayPairedClient) => void;
  onFriendsUpdated?: (snap: FriendsSnapshot) => void;
  onServerHandover?: () => void;
  onReconnect?: () => void;
  onDisconnect?: () => void;
}

// Share a single EventSource("/api/v1/events") across all in-page subscribers (App, appUpdate, etc.)
// so each browser tab uses one fewer permanent HTTP/1.1 connection slot.
const globalSSESubs = new Set<GlobalSSEHandlers>();
let sharedGlobalES: EventSource | null = null;
let sharedGlobalRemoteClose: (() => void) | null = null;
let sharedGlobalOpenedOnce = false;

function dispatchGlobal<T>(fn: (sub: GlobalSSEHandlers, data: T) => void, data: T): void {
  for (const sub of Array.from(globalSSESubs)) {
    try {
      fn(sub, data);
    } catch {
      // isolate subscriber errors so one listener never breaks fan-out
    }
  }
}

function handleGlobalSSEEvent(eventName: string, rawData: string): void {
  if (eventName === "ready") {
    const isReconnect = sharedGlobalOpenedOnce;
    sharedGlobalOpenedOnce = true;
    for (const sub of Array.from(globalSSESubs)) {
      try {
        if (isReconnect) sub.onReconnect?.();
        else sub.onReady?.();
      } catch {
        // isolate subscriber errors
      }
    }
    return;
  }
  if (eventName === "server_handover") {
    for (const sub of Array.from(globalSSESubs)) {
      try {
        sub.onServerHandover?.();
      } catch {
        // isolate
      }
    }
    return;
  }
  let val: unknown;
  try {
    val = JSON.parse(rawData);
  } catch {
    return;
  }
  switch (eventName) {
    case "topic_updated":
      dispatchGlobal((s, d) => s.onTopicUpdated?.(d), val as Topic);
      break;
    case "topics_reordered":
      dispatchGlobal((s, d) => s.onTopicsReordered?.(d), val as { topics: Topic[] });
      break;
    case "topic_deleted":
      dispatchGlobal((s, d) => s.onTopicDeleted?.(d), val as { topicId: string });
      break;
    case "work_published":
      dispatchGlobal((s, d) => s.onWorkPublished?.(d), val as Work);
      break;
    case "work_updated":
      dispatchGlobal((s, d) => s.onWorkUpdated?.(d), val as Work);
      break;
    case "work_deleted":
      dispatchGlobal(
        (s, d) => s.onWorkDeleted?.(d),
        val as { id: string; slug?: string; topicId?: string },
      );
      break;
    case "commons_changed":
      dispatchGlobal((s, d) => s.onCommonsChanged?.(d), val as { updatedAt: string });
      break;
    case "schedules_changed":
      dispatchGlobal((s, d) => s.onSchedulesChanged?.(d), val as { updatedAt: string });
      break;
    case "companion_updated":
      dispatchGlobal((s, d) => s.onCompanionUpdated?.(d), val as CompanionSnapshot);
      break;
    case "approval_updated":
      dispatchGlobal((s, d) => s.onApprovalUpdated?.(d), val as Approval);
      break;
    case "topic_groups_changed":
      dispatchGlobal((s,d)=>s.onGroupsChanged?.(d), val as GroupResult);
      break;
    case "agents_changed":
      dispatchGlobal((s, d) => s.onAgentsChanged?.(d), val as { agents?: Agent[] });
      break;
    case "ui_style_changed":
      dispatchGlobal((s, d) => s.onUIStyleChanged?.(d), val as UIStyleSnapshot);
      break;
    case "update_auto_check":
      dispatchGlobal((s, d) => s.onAutoCheck?.(d), (val as { enabled: boolean }).enabled);
      break;
    case "update_channel":
      dispatchGlobal(
        (s, d) => s.onUpdateChannel?.(d),
        (val as { channel: UpdateChannel }).channel,
      );
      break;
    case "update_state":
      dispatchGlobal((s, d) => s.onUpdateState?.(d), val as UpdateStatus);
      break;
    case "library_changed":
      dispatchGlobal((s, d) => s.onLibraryChanged?.(d), val as { targets: string[] | null; problems: number });
      break;
    case "cli_update_state":
      dispatchGlobal((s, d) => s.onCLIUpdateState?.(d), val as CLIUpdateSnapshot);
      break;
    case "cli_update_auto_check":
      dispatchGlobal(
        (s, d) => s.onCLIUpdateAutoCheck?.(d),
        (val as { enabled: boolean }).enabled,
      );
      break;
    case "storage_scan_updated":
      dispatchGlobal((s, d) => s.onStorageScanUpdated?.(d), val as StorageSnapshot);
      break;
    case "usage_quotas_updated":
      dispatchGlobal((s, d) => s.onUsageQuotasUpdated?.(d), val as UsageQuotasResponse);
      break;
    case "plugins_updated":
      dispatchGlobal(
        (s, d) => s.onPluginsUpdated?.(d),
        val as { plugins: PluginInfo[]; presets?: CatCafePreset[] },
      );
      break;
    case "relay_status_updated":
      dispatchGlobal((s, d) => s.onRelayStatusUpdated?.(d), val as RelayStatusView);
      break;
    case "relay_client_paired":
      dispatchGlobal((s, d) => s.onRelayClientPaired?.(d), val as RelayPairedClient);
      break;
    case "friends_updated":
      dispatchGlobal((s, d) => s.onFriendsUpdated?.(d), val as FriendsSnapshot);
      break;
  }
}

function ensureSharedGlobalES(preserveOpenedOnce = false): void {
  if (relayClient.isRemoteMode()) {
    if (sharedGlobalRemoteClose || !relayClient.getActiveHostId()) return;
    if (!preserveOpenedOnce) sharedGlobalOpenedOnce = false;
    sharedGlobalRemoteClose = relayClient.openSSE(
      "/api/v1/events",
      handleGlobalSSEEvent,
      () => {
        sharedGlobalRemoteClose = null;
        for (const sub of Array.from(globalSSESubs)) {
          try {
            sub.onDisconnect?.();
          } catch {
            // isolate
          }
        }
      },
    );
    return;
  }

  if (sharedGlobalES || typeof EventSource === "undefined") return;
  const es = new EventSource("/api/v1/events");
  sharedGlobalES = es;
  if (!preserveOpenedOnce) {
    sharedGlobalOpenedOnce = false;
  }

  const eventNames = [
    "ready",
    "topic_updated",
    "topics_reordered",
    "topic_deleted",
    "work_published",
    "work_updated",
    "work_deleted",
    "commons_changed",
    "schedules_changed",
    "companion_updated",
    "approval_updated",
    "topic_groups_changed",
    "agents_changed",
    "ui_style_changed",
    "update_auto_check",
    "update_channel",
    "update_state",
    "library_changed",
    "cli_update_state",
    "cli_update_auto_check",
    "storage_scan_updated",
    "usage_quotas_updated",
    "plugins_updated",
    "relay_status_updated",
    "relay_client_paired",
    "friends_updated",
    "server_handover",
  ];
  for (const name of eventNames) {
    es.addEventListener(name, (e) => {
      handleGlobalSSEEvent(name, (e as MessageEvent).data ?? "");
    });
  }
  es.addEventListener("error", () => {
    for (const sub of Array.from(globalSSESubs)) {
      try {
        sub.onDisconnect?.();
      } catch {
        // isolate subscriber errors
      }
    }
  });
}

function closeSharedGlobalES(preserveOpenedOnce = false): void {
  if (sharedGlobalES) {
    sharedGlobalES.close();
    sharedGlobalES = null;
  }
  if (sharedGlobalRemoteClose) {
    sharedGlobalRemoteClose();
    sharedGlobalRemoteClose = null;
  }
  if (!preserveOpenedOnce) {
    sharedGlobalOpenedOnce = false;
  }
}

/** Force-recreate the shared global EventSource when recovering from a dropped backend connection or switching remote host. */
export function reconnectGlobalEvents(): void {
  if (globalSSESubs.size === 0) return;
  if (!relayClient.isRemoteMode() && typeof EventSource === "undefined") return;
  const hadOpened = sharedGlobalOpenedOnce;
  closeSharedGlobalES(hadOpened);
  ensureSharedGlobalES(hadOpened);
}

export function subscribeGlobalEvents(h: GlobalSSEHandlers): () => void {
  const alreadyOpen = (sharedGlobalES !== null || sharedGlobalRemoteClose !== null) && sharedGlobalOpenedOnce;
  globalSSESubs.add(h);
  ensureSharedGlobalES();

  if (alreadyOpen && h.onReady) {
    queueMicrotask(() => {
      if (globalSSESubs.has(h)) {
        try {
          h.onReady?.();
        } catch {
          // isolate subscriber errors
        }
      }
    });
  }

  return () => {
    globalSSESubs.delete(h);
    if (globalSSESubs.size === 0) {
      closeSharedGlobalES();
    }
  };
}

/** Test-only helper to clear shared global SSE state between unit tests. */
export function resetGlobalEventsForTest(): void {
  globalSSESubs.clear();
  closeSharedGlobalES();
}

export const STATUS_META: Record<
  TopicStatus,
  { label: string; color: string; tint: string; ink: string }
> = {
  needs_reply: {
    get label() {
      return tr("等你回复", "Needs reply");
    },
    color: "var(--amber)",
    tint: "var(--amber-tint)",
    ink: "#8a5708",
  },
  error: {
    get label() {
      return tr("出错了", "Error");
    },
    color: "var(--danger)",
    tint: "var(--danger-tint)",
    ink: "#b32626",
  },
  working: {
    get label() {
      return tr("活跃", "Working");
    },
    color: "var(--blue)",
    tint: "var(--blue-tint)",
    ink: "var(--blue)",
  },
  idle: {
    get label() {
      return tr("空闲", "Idle");
    },
    color: "var(--dot-idle)",
    tint: "transparent",
    ink: "var(--ink-3)",
  },
};
