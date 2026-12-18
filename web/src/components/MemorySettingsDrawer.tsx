import { AlertTriangle, Plus, RefreshCw, X } from "lucide-react";
import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { api, type Agent, type MemoryConfig, type MemoryStatus } from "../lib/api";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { NumberField } from "./NumberField";
import {
  agentName, errorText, findMemoryAgent, isMemoryConfigDirty,
  memoryAutomationLabel, parsePositiveMinutes, readyMemoryAgents, toMemoryConfigDraft,
} from "./memoryViewUtils";
import "./MemorySettingsDrawer.css";
interface Props {
  open: boolean; status: MemoryStatus | null; statusLoading: boolean; statusErr: string | null;
  agents: Agent[];
  onClose: () => void; onStatusChange: (status: MemoryStatus) => void;
  onRetryStatus: () => void; onOpenMembersSettings: () => void;
}
function Switch(props: { checked: boolean; label: string; disabled: boolean; onToggle: () => void }) {
  return <button type="button" role="switch" aria-checked={props.checked} aria-label={props.label}
    className={`mem-switch${props.checked ? " is-on" : ""}`} disabled={props.disabled}
    onClick={props.onToggle} />;
}

export function MemorySettingsDrawer(props: Props) {
  const { open, status, statusLoading, statusErr, agents } = props;
  const { onClose, onStatusChange, onRetryStatus } = props;
  const [draft, setDraft] = useState(() => toMemoryConfigDraft(status?.config));
  const [saving, setSaving] = useState(false);
  const [configErr, setConfigErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const config = status?.config;
  const readyAgents = useMemo(() => readyMemoryAgents(agents), [agents]);
  const configAgentValid = Boolean(findMemoryAgent(readyAgents, config?.agentId ?? ""));
  const selectedAgent = findMemoryAgent(readyAgents, draft.agentId);
  const automationReady = Boolean(selectedAgent);
  useEffect(() => {
    if (!open || !config) return;
    const valid = configAgentValid;
    setDraft({
      ...toMemoryConfigDraft(config),
      enabled: valid && Boolean(config.enabled),
      dreamEnabled: valid && Boolean(config.dreamEnabled),
    });
    setConfigErr(null);
  }, [open, config, configAgentValid]);
  const patch = (values: Partial<typeof draft>) => {
    setDraft((prev) => ({ ...prev, ...values }));
    setSaved(false); setConfigErr(null);
  };
  const close = () => { setSaved(false); onClose(); };
  const selectAgent = (agentId: string) => {
    if (agentId === draft.agentId) return;
    patch(selectedAgent ? { agentId } : { agentId, enabled: false, dreamEnabled: false });
  };
  const handleSave = async () => {
    if (!status || !config) return;
    if ((draft.enabled || draft.dreamEnabled) && !automationReady)
      return setConfigErr("请先选择负责整理的猫猫");
    const effectiveEnabled = automationReady && draft.enabled;
    const effectiveDreamEnabled = automationReady && draft.dreamEnabled;
    const minutes = parsePositiveMinutes(draft.dreamIntervalMinutes);
    if (effectiveDreamEnabled && minutes === null)
      return setConfigErr("整理周期需为正整数（分钟）");
    const fallbackMinutes = parsePositiveMinutes(String(config.dreamIntervalMinutes ?? "")) ?? 60;
    const nextConfig: MemoryConfig = {
      enabled: effectiveEnabled,
      dreamEnabled: effectiveDreamEnabled,
      dreamIntervalMinutes: minutes ?? fallbackMinutes,
      agentId: selectedAgent?.id ?? "",
    };
    setSaving(true); setConfigErr(null); setSaved(false);
    try {
      const next = await api.updateMemoryConfig(nextConfig);
      onStatusChange(next); setSaved(true);
    } catch (e) { setConfigErr(errorText(e)); }
    finally { setSaving(false); }
  };
  if (!open) return null;
  const isDirty = isMemoryConfigDirty(draft, config);
  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>) =>
    { if (e.key === "Escape") { e.preventDefault(); close(); } };
  return (
    <div className="mem-drawer-layer">
      <div className="mem-drawer-scrim" onMouseDown={close}/>
      <aside id="memory-settings-drawer" className="mem-drawer" role="dialog" aria-modal="true"
        aria-labelledby="mem-drawer-title" tabIndex={-1} onKeyDown={onKeyDown}>
        <div className="mem-drawer-head">
          <span id="mem-drawer-title" className="mem-drawer-title">长期记忆设置</span>
          <button type="button" className="icon-btn" autoFocus aria-label="关闭长期记忆设置" onClick={close}><X size={15} /></button>
        </div>
        <div className="mem-drawer-body thin-scroll">
          {statusErr && (
            <div className="mem-banner is-err" role="alert">
              <span>读取状态失败：{statusErr}</span><button type="button" className="btn btn-sm ghost"
                onClick={onRetryStatus}>重试</button></div>
          )}
          {!status ? (
            <div className="mem-state" role="status">
              {statusLoading ? (<><RefreshCw size={17} className="is-spinning"/><span>正在读取设置…</span></>)
                : (<><span>暂未读取到长期记忆状态</span><button type="button" className="btn btn-sm"
                  onClick={onRetryStatus}>重新读取</button></>)}
            </div>
          ) : (
            <section className="mem-sec" aria-label="自动提炼设置">
              <div className="mem-sec-head"><span>自动提炼</span>
                <span>{memoryAutomationLabel({
                  enabled: automationReady && draft.enabled,
                  dreamEnabled: automationReady && draft.dreamEnabled,
                })}</span></div>
              <div className="inset-group">
                <div className="mem-field">
                  <span className="mem-field-label">负责整理的猫猫</span>
                  {readyAgents.length === 0 ? (
                    <div className="mem-empty-box">
                      <span>还没有可用的团队成员，自动摘要与自动做梦暂不可用。</span>
                      <button type="button" className="btn btn-sm" onClick={() => {
                        close(); props.onOpenMembersSettings();
                      }}>
                        <Plus size={13} /><span>前往 设置 → 团队成员</span></button>
                    </div>
                  ) : (
                    <>
                      <div className="mem-cats" role="group" aria-label="负责整理的猫猫">
                        {readyAgents.map((agent) => (
                          <button key={agent.id} type="button" disabled={saving}
                            className={`mem-cat-btn${draft.agentId === agent.id ? " is-selected" : ""}`}
                            aria-pressed={draft.agentId === agent.id} title={agentName(agent)}
                            onClick={() => selectAgent(agent.id)}>
                            <AgentAvatar agent={agent} size={AVATAR_SIZE.compact} />
                            <span>{agentName(agent)}</span>
                          </button>
                        ))}
                      </div>
                      {!selectedAgent && (
                        <div className="mem-note" role="status">
                          {draft.agentId
                            ? "原先选择的猫猫已不可用，请重新选择一只；自动摘要与自动做梦暂不可用。"
                            : "先选择一只猫猫，才能开启自动摘要或自动做梦；手动管理记忆不受影响。"}
                        </div>
                      )}
                    </>
                  )}
                </div>
                <div className="inset-div"/>
                <div className="mem-row">
                  <div className="mem-row-copy"><span>自动摘要</span><small>从对话中提炼值得长期记住的信息</small></div>
                  <Switch checked={automationReady && draft.enabled} label="自动摘要"
                    disabled={saving || !automationReady}
                    onToggle={() => patch({ enabled: !draft.enabled })}/></div>
                <div className="inset-div"/>
                <div className="mem-row">
                  <div className="mem-row-copy"><span>自动做梦</span><small>按周期整理、合并并清理过期记忆</small></div>
                  <Switch checked={automationReady && draft.dreamEnabled} label="自动做梦"
                    disabled={saving || !automationReady}
                    onToggle={() => patch({ dreamEnabled: !draft.dreamEnabled })}/></div>
                <div className="inset-div"/>
                <div className="mem-field">
                  <label htmlFor="mem-interval">整理周期（分钟）</label>
                  <NumberField id="mem-interval" value={draft.dreamIntervalMinutes}
                    min={1} step={1} unit="分钟" fullWidth disabled={saving}
                    ariaLabel="整理周期（分钟）"
                    onChange={(next) => patch({ dreamIntervalMinutes: next })}/>
                </div>
                <div className="inset-div"/>
                <div className="mem-warn"><AlertTriangle size={14}/>
                  <span>启用自动摘要或自动做梦后，相关对话与记忆内容会交由此猫猫整理。</span></div>
                <div className="inset-div"/>
                <div className="mem-save-row">
                  <span className={`mem-note${configErr ? " is-err" : saved ? " is-ok" : ""}`}
                    role={configErr ? "alert" : "status"}>
                    {configErr || (saved ? "已保存" : isDirty ? "有未保存修改" : "")}</span>
                  <button type="button" className="btn btn-sm primary" disabled={saving || !isDirty}
                    onClick={() => void handleSave()}>{saving ? "保存中…" : "保存设置"}</button>
                </div>
              </div>
            </section>
          )}
        </div>
      </aside>
    </div>
  );
}
