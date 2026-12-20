import {
  ChevronRight,
  FileText,
  Layers,
  Plus,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type LibraryViewData } from "../../lib/api";
import { isImeComposing } from "../../lib/ime";
import { useI18n } from "../../lib/i18n";
import {
  AgentBrandIcon,
  AgentHandChips,
  groupTwinTargets,
  type TargetGroup,
} from "../LibraryAgentIcons";
import {
  firstContentLine,
  tildePath,
  type LibraryNotice,
  type RunLibraryMutation,
} from "./helpers";

interface InstructionsTabProps {
  data: LibraryViewData;
  busy: boolean;
  draftResetSeq: number;
  setBusy: (busy: boolean) => void;
  setNotice: (notice: LibraryNotice | null) => void;
  applyView: (v: LibraryViewData, resetDrafts?: boolean) => void;
  runMutation: RunLibraryMutation;
}

export function InstructionsTab({
  data,
  busy,
  draftResetSeq,
  setBusy,
  setNotice,
  applyView,
  runMutation,
}: InstructionsTabProps) {
  const { L } = useI18n();
  const [openSetId, setOpenSetId] = useState<string | null>(null);
  const [openAgentKey, setOpenAgentKey] = useState<string | null>(null);
  const [setDrafts, setSetDrafts] = useState<Record<string, { name: string; text: string }>>(() => {
    const init: Record<string, { name: string; text: string }> = {};
    for (const s of data.instrSets) {
      init[s.id] = { name: s.name, text: s.text };
    }
    return init;
  });
  const [addingSet, setAddingSet] = useState(false);
  const [newSetName, setNewSetName] = useState("");
  const [confirmRemoveSetId, setConfirmRemoveSetId] = useState<string | null>(null);
  const [confirmResetSetId, setConfirmResetSetId] = useState<string | null>(null);

  useEffect(() => {
    setSetDrafts((prev) => {
      const next: Record<string, { name: string; text: string }> = { ...prev };
      for (const s of data.instrSets) {
        if (!(s.id in next)) {
          next[s.id] = { name: s.name, text: s.text };
        }
      }
      return next;
    });
  }, [data.instrSets]);

  useEffect(() => {
    if (draftResetSeq === 0) return;
    const next: Record<string, { name: string; text: string }> = {};
    for (const s of data.instrSets) {
      next[s.id] = { name: s.name, text: s.text };
    }
    setSetDrafts(next);
  }, [draftResetSeq, data.instrSets]);

  const instrTargets = useMemo(() => data.targets.filter((t) => t.canInstructions), [data]);
  const enabledInstrTargets = useMemo(
    () => instrTargets.filter((t) => (data.instrAgents ?? []).includes(t.id)),
    [instrTargets, data],
  );

  const instrAgentGroups = useMemo(() => {
    const groups = groupTwinTargets(instrTargets);
    const activeSet = new Set(data.instrAgents ?? []);
    return [...groups].sort((a, b) => {
      const aOn = a.ids.some((id) => activeSet.has(id));
      const bOn = b.ids.some((id) => activeSet.has(id));
      if (aOn !== bOn) return aOn ? -1 : 1;
      return 0;
    });
  }, [instrTargets, data]);

  const dirtyInstrSets = useMemo(() => {
    return data.instrSets.filter((s) => {
      const d = setDrafts[s.id];
      if (!d) return false;
      return d.text !== s.text || d.name !== s.name;
    });
  }, [data, setDrafts]);

  const handleSaveDirtyInstructions = useCallback(async () => {
    if (dirtyInstrSets.length === 0 || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      let lastView: LibraryViewData | null = null;
      let probCount = 0;
      for (const s of dirtyInstrSets) {
        const d = setDrafts[s.id];
        if (!d) continue;
        const res = await api.updateLibraryInstrSet(s.id, {
          name: s.id === "default" ? undefined : d.name,
          text: d.text,
        });
        lastView = res.view;
        probCount = res.view.problems?.length ?? res.sync?.problems?.length ?? 0;
      }
      if (lastView) {
        applyView(lastView, true);
      }
      if (probCount > 0) {
        setNotice({
          kind: "warn",
          text: L(`已保存，但有 ${probCount} 项同步提示`, `Saved with ${probCount} sync warning(s)`),
        });
      } else {
        setNotice({ kind: "ok", text: L("指令集已保存并同步", "Instruction sets saved and synced") });
      }
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }, [applyView, busy, dirtyInstrSets, L, setBusy, setDrafts, setNotice]);

  const handleDiscardDirtyInstructions = useCallback(() => {
    const next: Record<string, { name: string; text: string }> = {};
    for (const s of data.instrSets) {
      next[s.id] = { name: s.name, text: s.text };
    }
    setSetDrafts(next);
  }, [data]);

  useEffect(() => {
    if (dirtyInstrSets.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSaveDirtyInstructions();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dirtyInstrSets.length, handleSaveDirtyInstructions]);

  const handleToggleInstrAgentGroup = (g: TargetGroup, turnOn: boolean) => {
    const idSet = new Set(g.ids);
    const current = data.instrAgents ?? [];
    const next = turnOn
      ? Array.from(new Set([...current, ...g.ids]))
      : current.filter((id) => !idSet.has(id));
    void runMutation(() => api.setLibraryInstrAgents(next));
  };

  const activeSetNames = useMemo(() => {
    return data.instrSets
      .filter((s) => s.on)
      .map((s) => s.name || L("默认全局指令", "Default Global Instructions"));
  }, [data, L]);

  const missingBuiltinTemplates = useMemo(() => {
    if (!data.builtinInstrTemplates?.length) return [];
    const existingIds = new Set(data.instrSets.map((s) => s.id));
    return data.builtinInstrTemplates.filter((tpl) => !existingIds.has(tpl.id));
  }, [data]);

  const isMac =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

  return (
  <>
    <p className="lib-intro">
      {L(
        "写一次，开启中的指令在猫咖对话里默认生效；下方开启的 Agent 还会同步写入各自的全局指令文件（不会重复注入）。数据目录：",
        "Write once — enabled instructions apply in Clowder chats by default, and also sync to each enabled agent's global instruction file without duplicating. Data dir: ",
      )}
      <span className="lib-mono">{tildePath(data.dir)}</span>
    </p>

    {/* Card 1: Shared instruction sets */}
    <div className="lib-card lib-sets">
      <div className="lib-cardhead">
        <span className="lib-glyph">
          <FileText size={14} />
        </span>
        <span className="lib-cardhead-title">{L("共享指令", "Shared Instructions")}</span>
        <span className="lib-cardhead-note">Markdown · {isMac ? "⌘S" : "Ctrl+S"}</span>
      </div>

      {data.instrSets.map((s) => {
        const isOpen = openSetId === s.id;
        const draft = setDrafts[s.id] ?? { name: s.name, text: s.text };
        const dirty = draft.text !== s.text || draft.name !== s.name;
        const summary = firstContentLine(draft.text);
        const setAgents = s.agents ?? [];
        const enabledIds = new Set(enabledInstrTargets.map((t) => t.id));
        const given = setAgents.filter((id) => enabledIds.has(id));
        const coversAllEnabled =
          enabledInstrTargets.length > 0 &&
          ((!s.picked && given.length === 0) ||
            enabledInstrTargets.every((t) => given.includes(t.id)));
        // Match Magpie: only show agent hand inline when scoped to a true subset
        const showInlineHand =
          s.on && enabledInstrTargets.length > 0 && !coversAllEnabled;

        return (
          <div key={s.id} className="lib-group-item">
            <div
              className={`lib-row is-clickable is-stacked lib-set${isOpen ? " is-open" : ""}${s.on ? " is-on" : ""}`}
              onClick={() => {
                setOpenSetId(isOpen ? null : s.id);
                setConfirmRemoveSetId(null);
                setConfirmResetSetId(null);
              }}
            >
              <div className="lib-row-main">
                <div className="lib-who">
                  <div className="lib-name-line">
                    <span className="lib-name">{s.name || L("默认全局指令", "Default Global Instructions")}</span>
                  </div>
                  <div className="lib-sub">{summary || L("空白", "Empty")}</div>
                </div>

                <div className="lib-row-end">
                  {dirty && (
                    <div className="lib-tags">
                      <span className="lib-tag is-warn">{L("未保存", "Unsaved")}</span>
                    </div>
                  )}

                  <button
                    type="button"
                    role="switch"
                    aria-checked={s.on}
                    aria-label={L(`开关 ${s.name || "默认全局指令"}`, `Toggle ${s.name || "Default Global Instructions"}`)}
                    className={`lib-switch${s.on ? " is-on" : ""}`}
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      void runMutation(() =>
                        api.updateLibraryInstrSet(s.id, { on: !s.on }),
                      );
                    }}
                  />
                  <span className="lib-chev">
                    <ChevronRight size={13} />
                  </span>
                </div>
              </div>

              {showInlineHand && (
                <div className="lib-row-foot is-no-glyph">
                  <AgentHandChips
                    targets={enabledInstrTargets}
                    selected={given}
                    instructions
                    allAgents={!s.picked && setAgents.length === 0}
                    disabled={busy}
                    onChange={(next, allSelected) =>
                      void runMutation(() =>
                        api.updateLibraryInstrSet(s.id, {
                          agents: allSelected ? [] : next,
                          picked: !allSelected,
                        }),
                      )
                    }
                  />
                </div>
              )}
            </div>

            {isOpen && (
              <div className="lib-detail" onClick={(e) => e.stopPropagation()}>
                <div className="lib-detail-top">
                  {s.id !== "default" ? (
                    <input
                      className="lib-input lib-setname"
                      value={draft.name}
                      onChange={(e) =>
                        setSetDrafts((prev) => ({
                          ...prev,
                          [s.id]: { ...draft, name: e.target.value },
                        }))
                      }
                      placeholder={L("指令集名称", "Instruction set name")}
                    />
                  ) : (
                    <span className="lib-lab">{L(`主指令集 · ${s.lines} 行`, `Main set · ${s.lines} lines`)}</span>
                  )}
                  {s.id !== "default" && <span className="lib-lab">{L(`${s.lines} 行`, `${s.lines} lines`)}</span>}
                </div>

                <textarea
                  className="lib-textarea"
                  value={draft.text}
                  spellCheck={false}
                  onChange={(e) =>
                    setSetDrafts((prev) => ({
                      ...prev,
                      [s.id]: { ...draft, text: e.target.value },
                    }))
                  }
                  placeholder={L("写所有 Agent 共同遵守的规则、代码风格、工作流或人物画像...", "Write shared rules, coding style, workflows, or persona for all agents...")}
                />

                {s.on && enabledInstrTargets.length > 0 && (
                  <div className="lib-detail-row-head">
                    <span className="lib-lab">
                      {coversAllEnabled
                        ? L("分发给下方全部已开启的 Agent", "Synced to all enabled agents below")
                        : L(
                            `仅分发给已点亮的 Agent（${given.length}/${enabledInstrTargets.length}）`,
                            `Synced only to selected agents (${given.length}/${enabledInstrTargets.length})`,
                          )}
                    </span>
                    <AgentHandChips
                      targets={enabledInstrTargets}
                      selected={given}
                      instructions
                      allAgents={!s.picked && setAgents.length === 0}
                      disabled={busy}
                      onChange={(next, allSelected) =>
                        void runMutation(() =>
                          api.updateLibraryInstrSet(s.id, {
                            agents: allSelected ? [] : next,
                            picked: !allSelected,
                          }),
                        )
                      }
                    />
                  </div>
                )}

                {s.id !== "default" && (
                  <div className="lib-detail-acts">
                    {s.builtin &&
                      (confirmResetSetId === s.id ? (
                        <>
                          <button
                            type="button"
                            className="btn primary btn-sm"
                            disabled={busy}
                            onClick={() => {
                              setConfirmResetSetId(null);
                              void runMutation(
                                () => api.restoreLibraryBuiltinInstrSet(s.id),
                                L(`已恢复「${s.name}」为默认模板`, `Restored "${s.name}" to default template`),
                                { resetDrafts: true },
                              );
                            }}
                          >
                            {L("确认恢复默认模板", "Confirm restore template")}
                          </button>
                          <button
                            type="button"
                            className="btn ghost btn-sm"
                            onClick={() => setConfirmResetSetId(null)}
                          >
                            {L("取消", "Cancel")}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn ghost btn-sm"
                          disabled={busy}
                          onClick={() => {
                            setConfirmRemoveSetId(null);
                            setConfirmResetSetId(s.id);
                          }}
                        >
                          <RotateCcw size={12} />
                          <span>{L("恢复默认模板", "Restore default template")}</span>
                        </button>
                      ))}
                    {confirmRemoveSetId === s.id ? (
                      <>
                        <button
                          type="button"
                          className="btn danger-fill btn-sm"
                          disabled={busy}
                          onClick={() => {
                            setConfirmRemoveSetId(null);
                            setConfirmResetSetId(null);
                            setOpenSetId(null);
                            void runMutation(
                              () => api.deleteLibraryInstrSet(s.id),
                              L(`已删除指令集「${s.name}」`, `Deleted instruction set "${s.name}"`),
                              { resetDrafts: true },
                            );
                          }}
                        >
                          {L(`确认删除「${s.name}」及其正文`, `Confirm delete "${s.name}" and its content`)}
                        </button>
                        <button
                          type="button"
                          className="btn ghost btn-sm"
                          onClick={() => setConfirmRemoveSetId(null)}
                        >
                          {L("取消", "Cancel")}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn danger-ghost btn-sm"
                        disabled={busy}
                        onClick={() => {
                          setConfirmResetSetId(null);
                          setConfirmRemoveSetId(s.id);
                        }}
                      >
                        {L("删除指令集", "Delete set")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}

      {addingSet ? (
        <div className="lib-row lib-setnew">
          <input
            className="lib-input lib-setname-grow"
            autoFocus
            value={newSetName}
            onChange={(e) => setNewSetName(e.target.value)}
            onKeyDown={async (e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Escape") {
                setAddingSet(false);
                setNewSetName("");
              } else if (e.key === "Enter" && newSetName.trim() && !busy) {
                const name = newSetName.trim();
                const res = await runMutation(
                  () => api.createLibraryInstrSet({ name, text: "", on: true }),
                  L(`已创建指令集「${name}」`, `Created instruction set "${name}"`),
                );
                if (res) {
                  const created = res.view.instrSets.find((x) => x.name === name);
                  if (created) setOpenSetId(created.id);
                  setNewSetName("");
                  setAddingSet(false);
                }
              }
            }}
            placeholder={L("输入名称，例如：代码风格、人物画像...", "Enter a name, e.g. Coding Style, Persona...")}
          />
          <button
            type="button"
            className="btn ghost btn-sm"
            onClick={() => {
              setAddingSet(false);
              setNewSetName("");
            }}
          >
            {L("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="btn primary btn-sm"
            disabled={busy || !newSetName.trim()}
            onClick={async () => {
              const name = newSetName.trim();
              const res = await runMutation(
                () => api.createLibraryInstrSet({ name, text: "", on: true }),
                L(`已创建指令集「${name}」`, `Created instruction set "${name}"`),
              );
              if (res) {
                const created = res.view.instrSets.find((x) => x.name === name);
                if (created) setOpenSetId(created.id);
                setNewSetName("");
                setAddingSet(false);
              }
            }}
          >
            {L("添加", "Add")}
          </button>
        </div>
      ) : (
        <div className="lib-setadd">
          <button
            type="button"
            className="lib-action-link"
            onClick={() => setAddingSet(true)}
          >
            <Plus size={13} />
            <span>{L("新建指令集", "New instruction set")}</span>
          </button>
          {missingBuiltinTemplates.length > 0 && (
            <div className="lib-setadd-presets">
              <span className="lib-setadd-presets-label">{L("内置模板：", "Built-in templates:")}</span>
              {missingBuiltinTemplates.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  className="lib-action-link is-preset"
                  disabled={busy}
                  title={tpl.summary}
                  onClick={async () => {
                    const res = await runMutation(
                      () => api.restoreLibraryBuiltinInstrSet(tpl.id),
                      L(`已添加内置指令集「${tpl.name}」`, `Added built-in instruction set "${tpl.name}"`),
                      { resetDrafts: true },
                    );
                    if (res) {
                      setOpenSetId(tpl.id);
                    }
                  }}
                >
                  <RotateCcw size={12} />
                  <span>{tpl.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>

    {/* Section header for Agents */}
    <div className="lib-group-head">
      <span className="lib-group-label">Agents</span>
      <span className="lib-group-note">
        {activeSetNames.length > 0
          ? L(`正在读取 ${activeSetNames.join("、")}`, `Reading ${activeSetNames.join(", ")}`)
          : L("当前所有指令集均已关闭", "All instruction sets are currently off")}
      </span>
      <span className="lib-group-right">{L("只写标记块之间，保留你手写的内容", "Writes inside marker blocks only; preserves your edits")}</span>
    </div>

    {/* Card 2: Installed Agents list */}
    <div className="lib-card">
      {instrAgentGroups.length === 0 ? (
        <div className="lib-none">{L("未检测到支持全局指令文件的本机 Agent。", "No local agents supporting global instruction files detected.")}</div>
      ) : (
        instrAgentGroups.map((g) => {
          const isOn = g.ids.some((id) => (data.instrAgents ?? []).includes(id));
          const isOpen = openAgentKey === g.key;
          return (
            <div key={g.key} className="lib-group-item">
              <div
                className={`lib-row is-clickable${isOpen ? " is-open" : ""}${isOn ? "" : " is-dim-icon"}`}
                onClick={() => setOpenAgentKey(isOpen ? null : g.key)}
              >
                <AgentBrandIcon
                  id={g.primary.id}
                  name={g.primary.name}
                  size={20}
                  className="lib-row-brand"
                />
                <div className="lib-who">
                  <div className="lib-name-line">
                    <span className="lib-name">{g.label}</span>
                  </div>
                  <div className="lib-sub is-mono">
                    {tildePath(g.primary.instructionsPath)}
                  </div>
                </div>

                <div className="lib-tags">
                  {g.overrideExists && (
                    <span
                      className="lib-tag is-warn"
                      title={L(`检测到 ${g.overridePath} 存在，会覆盖主指令文件`, `Detected ${g.overridePath}, which overrides the main instruction file`)}
                    >
                      {L("存在覆盖文件", "Override file")}
                    </span>
                  )}
                  {g.ownInstrLines > 0 && (
                    <span
                      className="lib-tag"
                      title={L("该文件含你自己的手写内容，猫咖会完整保留", "Contains your own handwritten notes; Clowder preserves them")}
                    >
                      {L(`自有 ${g.ownInstrLines} 行`, `${g.ownInstrLines} custom lines`)}
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  role="switch"
                  aria-checked={isOn}
                  aria-label={L(`${g.label} 同步指令`, `Sync instructions for ${g.label}`)}
                  className={`lib-switch${isOn ? " is-on" : ""}`}
                  disabled={busy}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleToggleInstrAgentGroup(g, !isOn);
                  }}
                />
                <span className="lib-chev">
                  <ChevronRight size={13} />
                </span>
              </div>

              {isOpen && (
                <div className="lib-detail is-agent-detail" onClick={(e) => e.stopPropagation()}>
                  {g.overrideExists && (
                    <div className="lib-warn-box">
                      {L(
                        <>检测到 <span className="lib-mono">{tildePath(g.overridePath)}</span> 非空，{g.primary.name} 会优先读取该文件而忽略主文件。</>,
                        <>Detected non-empty <span className="lib-mono">{tildePath(g.overridePath)}</span>; {g.primary.name} reads it instead of the main file.</>,
                      )}
                    </div>
                  )}
                  <div className="lib-aside">
                    {L("写入位置：", "Target path: ")}<span className="lib-mono">{g.primary.instructionsPath}</span>
                  </div>
                  {g.ids.length > 1 && (
                    <div className="lib-aside">
                      {L(`${g.label} 共用同一份全局指令文件，开关会自动保持同步。`, `${g.label} share the same global instruction file and stay toggled together.`)}
                    </div>
                  )}
                  {g.primary.id === "cursor" && (
                    <div className="lib-aside">
                      {L("Cursor 仅对位于用户主目录下的项目自动加载该规则文件。", "Cursor only auto-loads this rule file for projects inside your home directory.")}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })
      )}
    </div>

    {/* Sticky floating save bar when any instruction set has unsaved edits */}
    {dirtyInstrSets.length > 0 && (
      <div className="lib-savebar">
        <span className="lib-savebar-note">
          {L(`有 ${dirtyInstrSets.length} 处未保存的指令修改`, `${dirtyInstrSets.length} unsaved instruction edit(s)`)}
        </span>
        <div className="lib-savebar-acts">
          <button
            type="button"
            className="btn ghost btn-sm"
            disabled={busy}
            onClick={handleDiscardDirtyInstructions}
          >
            {L("放弃", "Discard")}
          </button>
          <button
            type="button"
            className="btn primary btn-sm"
            disabled={busy}
            onClick={() => void handleSaveDirtyInstructions()}
          >
            {L("保存并同步", "Save & sync")}
          </button>
        </div>
      </div>
    )}
  </>
  );
}
