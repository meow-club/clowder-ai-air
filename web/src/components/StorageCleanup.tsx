import { createContext, useContext, useSyncExternalStore } from "react";
import { api, type Agent, type StorageEntry, type StorageSnapshot, type WorktreeCleanupResult } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { canRevealStorage } from "../lib/storage";
import { AgentAvatar, AVATAR_SIZE } from "../ui/AgentAvatar";

type Progress = StorageSnapshot["cleanup"];

export function createCleanupStore() {
  let current: Progress;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    busy: () => !!current,
    set(next: Progress) {
      current = next;
      listeners.forEach(fn => fn());
    },
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
}

export type Failure = WorktreeCleanupResult & { path: string; bytes: number };
export type Receipt = { removed: number; skipped: Failure[]; kept: string[]; remaining: number };
export const CleanupContext = createContext<{
  store: ReturnType<typeof createCleanupStore>;
  failures: Map<string, Failure>;
  successes: Set<string>;
  dismiss: (path?: string) => void;
  scan: () => void;
  scanUntracked?: () => void;
  error: (message: string) => void;
}>(null!);

function locate(path?: string) {
  if (path) document.querySelector<HTMLElement>('[data-storage-path="' + CSS.escape(path) + '"]')?.scrollIntoView({ block: "center" });
}

export function useCleanupRow(path: string) {
  const { store, failures, successes } = useContext(CleanupContext);
  const phase = useSyncExternalStore(store.subscribe, () => {
    const p = store.get();
    return p?.currentPath === path ? p.phase : undefined;
  });
  const { L } = useI18n();
  const label = phase === "checking" ? L("正在检查…", "Checking…")
    : phase === "removing" ? L("正在清理…", "Removing…")
    : phase === "diagnosing" ? L("正在诊断…", "Diagnosing…")
    : successes.has(path) ? L("已移除", "Removed") : "";
  return { label, failure: failures.get(path) };
}

export function CleanupBar({ receipt, busy, onLocate }: {
  receipt?: Receipt; busy: boolean; onLocate: (path: string) => void;
}) {
  const { store, dismiss, scan, scanUntracked, error } = useContext(CleanupContext);
  const p = useSyncExternalStore(store.subscribe, store.get);
  const { L } = useI18n();
  const first = receipt?.skipped[0];
  const hasPartial = Boolean(receipt?.skipped.some(r => r.reason === "partial_removed"));
  if (!p && !receipt) return null;
  return <div className="storage-receipt storage-sticky" role="status">
    {p ? <div className="storage-line">
      <span>{p.phase === "checking" ? L("正在检查", "Checking") : p.phase === "diagnosing" ? L("正在诊断", "Diagnosing") : L("正在清理", "Removing")} {p.completed + 1}/{p.total} · {L("已移除", "Removed")} {p.removed}</span>
      {p.completed + 1 < p.total && <button className="storage-link" disabled={p.stopping}
        onClick={() => void api.stopStorageCleanup().catch(err => error(String(err)))}>
        {p.stopping ? L("当前项完成后停止", "Stopping after this item") : L("停止后续清理", "Stop after this item")}
      </button>}
    </div> : receipt && <>
      <div className="storage-line">
        <span>{L("已移除", "Removed")} {receipt.removed} · {L("跳过", "Skipped")} {receipt.skipped.length}
          {!!receipt.remaining && " · " + L("未开始 ", "Not started ") + receipt.remaining}</span>
        {first && <button className="storage-link" onClick={() => onLocate(first.path)}>{L("定位首个失败项", "First failure")}</button>}
        {hasPartial && scanUntracked && <button className="storage-link" disabled={busy} onClick={scanUntracked}>{L("扫描未登记目录", "Scan unregistered")}</button>}
        <button className="storage-link" disabled={busy} onClick={scan}>{L("重新扫描", "Rescan")}</button>
        <button onClick={() => dismiss()}>{L("收起", "Dismiss")}</button>
      </div>
      {receipt.kept.map((line, i) => <div key={i}>{line}</div>)}
    </>}
  </div>;
}

export function CleanupFailure({ failure: r, entry, reasons, agents, busy, onTopic, onReveal }: {
  failure: Failure; entry: StorageEntry; reasons: Record<string, string>; agents: Agent[];
  busy: boolean; onTopic: (id: string) => void; onReveal: () => void;
}) {
  const { scan, scanUntracked, dismiss, store } = useContext(CleanupContext);
  const { L } = useI18n();
  return <div className="storage-failure" role="status">
    <div>{reasons[r.reason ?? ""] ?? reasons.check_failed} {r.file} {r.process} {r.pid}
      {r.probeUnavailable && L("（未安装 lsof）", " (lsof unavailable)")}</div>
    <div className="storage-line">
      {agents.filter(a => r.agentIds?.includes(a.id)).map(a => <AgentAvatar key={a.id} agent={a} size={AVATAR_SIZE.compact} />)}
      {r.topicId && <button className="storage-link" onClick={() => onTopic(r.topicId!)}>{L("前往话题", "Open topic")}</button>}
      {r.reason === "cleaning_busy" && store.get()?.currentPath && <button className="storage-link" onClick={() => locate(store.get()?.currentPath)}>{L("查看当前任务", "Current task")}</button>}
      {r.reason === "partial_removed" && scanUntracked && <button className="storage-link" disabled={busy} onClick={scanUntracked}>{L("扫描未登记目录", "Scan unregistered")}</button>}
      {r.pathExists !== false && canRevealStorage(entry) && <button className="storage-link" disabled={busy} onClick={onReveal}>{L("在文件夹中显示", "Show in folder")}</button>}
      <button className="storage-link" disabled={busy} onClick={scan}>{L("重新扫描", "Rescan")}</button>
      <button onClick={() => dismiss(entry.path)}>{L("收起", "Dismiss")}</button>
    </div>
  </div>;
}
