import type { UpdateChannel, UpdateStatus } from "../desktopBridge.ts";
import { relayClient } from "../relayClient.ts";
import type { FriendsSnapshot, RelayPairedClient, RelayStatusView } from "./friends.ts";
import type {
  CLIUpdateSnapshot,
  CompanionSnapshot,
  PluginInfo,
  StorageSnapshot,
} from "./system.ts";
import type {
  ActiveAgentState,
  Agent,
  Approval,
  AuthRequiredEvent,
  CatCafePreset,
  GroupResult,
  Message,
  SuggestTask,
  ToolEvent,
  Topic,
  TopicQueueSnapshot,
  UIStyleSnapshot,
  Usage,
} from "./topics.ts";
import type { UsageQuotasResponse } from "./usage.ts";
import type { Work, WorkCardRef } from "./works.ts";
import type { TreeListing } from "./workspace.ts";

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
  onSuggestUpdated?: (snapshot: Pick<SuggestTask, "projectId" | "status">) => void;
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
    case "topic_group_suggest_updated":
      dispatchGlobal((s, d) => s.onSuggestUpdated?.(d), val as SuggestTask);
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
    "topic_group_suggest_updated",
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
