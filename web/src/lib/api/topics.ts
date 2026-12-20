import { relayClient } from "../relayClient.ts";
import { tr } from "../i18n.ts";
import { req } from "./client.ts";
import type { ScheduleMeta } from "./system.ts";
import type { WorkCardRef } from "./works.ts";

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

export type SuggestOptions = {
  agentId: string;
  scope: "all" | "ungrouped";
  mode: "existing_only" | "prefer_existing";
  granularity: "auto" | "compact" | "detailed";
  resume?: boolean;
};

export type SuggestTask = {
  runId: string;
  projectId: string;
  agentId: string;
  status: "running" | "partial_error" | "error" | "done" | "idle" | "canceled";
  stage: string;
  totalTopics: number;
  processedTopics: number;
  totalBatches: number;
  completedBatches: number;
  elapsedMs: number;
  estimatedRemainingMs: number | null;
  errorCode?: string;
  errorDetail?: string;
  errorMessage?: string;
  otherGroup: string;
  options: SuggestOptions;
  assignments: { topicId: string; groupName: string; expectedGroupName: string }[];
};

const suggestPath = (id: string) =>
  "/api/v1/projects/" + encodeURIComponent(id) + "/topic-groups/suggest/";

export const topicsApi = {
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
  startSuggestGroups: (id: string, options: SuggestOptions) =>
    req<SuggestTask>(suggestPath(id) + "start", { method: "POST", body: JSON.stringify(options) }),
  getSuggestGroupsStatus: (id: string) => req<SuggestTask>(suggestPath(id) + "status"),
  cancelSuggestGroups: (id: string) =>
    req<SuggestTask>(suggestPath(id) + "cancel", { method: "POST" }),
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
};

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
