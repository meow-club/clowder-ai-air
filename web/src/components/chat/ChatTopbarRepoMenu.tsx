import { Folder, FolderPlus, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Project, Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { FolderPickerPopover, shortenHomePath } from "../FolderPickerPopover";

export function ChatTopbarRepoMenu({
  topic,
  projects,
  onOpenFilesPanel,
  onAttachRefProject,
  onAttachRefPath,
  onRemoveProject,
  onSetPrimaryProject,
}: {
  topic: Topic;
  projects: Project[];
  onOpenFilesPanel: (openAttachPicker?: boolean) => void;
  onAttachRefProject: (projectId: string) => Promise<void>;
  onAttachRefPath: (dirPath: string) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
  onSetPrimaryProject: (projectId: string) => Promise<void>;
}) {
  const { L } = useI18n();
  const [repoMenuMode, setRepoMenuMode] = useState<"closed" | "summary" | "picker">("closed");
  const repoMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setRepoMenuMode("closed");
  }, [topic.id]);

  useEffect(() => {
    if (repoMenuMode !== "summary") return;
    const onPointerDown = (e: MouseEvent) => {
      if (repoMenuRef.current && !repoMenuRef.current.contains(e.target as Node)) {
        setRepoMenuMode("closed");
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setRepoMenuMode("closed");
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [repoMenuMode]);

  const primaryProject = topic.projects[0] ?? null;
  const extraRepoCount = Math.max(0, topic.projects.length - 1);
  const attachedPaths = useMemo(() => topic.projects.map((p) => p.path), [topic.projects]);

  return (
    <div className="crumb-repo-wrap" ref={repoMenuRef}>
      <button
        type="button"
        className={`crumb-repo-btn${repoMenuMode !== "closed" ? " is-open" : ""}`}
        title={
          primaryProject
            ? L(
                `主目录：${primaryProject.path}（点击查看或附挂参考目录）`,
                `Primary folder: ${primaryProject.path} (click to view or attach reference folders)`,
              )
            : L("当前未关联目录（点击挂载工作目录）", "No folder attached (click to attach)")
        }
        onClick={() => {
          setRepoMenuMode((m) => (m === "closed" ? "summary" : "closed"));
        }}
      >
        <Folder
          size={13}
          color={primaryProject ? "var(--blue)" : "var(--ink-3)"}
          style={{ flexShrink: 0 }}
        />
        {primaryProject ? (
          <>
            <span className="crumb-repo-name">{primaryProject.name}</span>
            {extraRepoCount > 0 && <span className="crumb-extra">+{extraRepoCount}</span>}
          </>
        ) : (
          <span className="crumb-extra">{L("纯讨论", "Discussion")}</span>
        )}
      </button>

      {repoMenuMode === "summary" && (
        <div className="crumb-popover">
          <div className="crumb-pop-head">
            <span>{L(`工作目录 (${topic.projects.length})`, `Folders (${topic.projects.length})`)}</span>
            <button
              type="button"
              className="crumb-pop-link"
              onClick={() => {
                setRepoMenuMode("closed");
                onOpenFilesPanel(false);
              }}
            >
              {L("打开文件树", "Open files")}
            </button>
          </div>

          {topic.projects.length === 0 ? (
            <div className="crumb-pop-empty">
              {L("当前为纯讨论话题，尚未关联本地目录", "Discussion-only topic — no local folder attached yet")}
            </div>
          ) : (
            topic.projects.map((repo, idx) => {
              const isPrimary = idx === 0;
              return (
                <div
                  key={repo.id}
                  className="crumb-pop-row"
                  onClick={() => {
                    setRepoMenuMode("closed");
                    onOpenFilesPanel(false);
                  }}
                >
                  <Folder
                    size={14}
                    style={{
                      color: isPrimary ? "var(--blue)" : "var(--ink-2)",
                      flexShrink: 0,
                    }}
                  />
                  <div className="crumb-pop-main">
                    <span className="crumb-pop-name">{repo.name}</span>
                    <span className="crumb-pop-path" title={repo.path}>
                      {shortenHomePath(repo.path)}
                    </span>
                  </div>
                  {isPrimary ? (
                    <span
                      className="repo-role-badge is-primary"
                      title={L("主工作目录（Agent 默认在此目录运行）", "Primary working directory (default cwd for agents)")}
                    >
                      {L("主目录", "Primary")}
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="repo-role-badge is-ref is-clickable"
                      title={L("点击设为主目录", "Set as primary folder")}
                      onClick={(e) => {
                        e.stopPropagation();
                        void onSetPrimaryProject(repo.id);
                      }}
                    >
                      {L("参考", "Ref")}
                    </button>
                  )}
                  {!isPrimary && (
                    <button
                      type="button"
                      className="crumb-pop-rm"
                      title={L("卸载此参考目录", "Detach reference folder")}
                      onClick={(e) => {
                        e.stopPropagation();
                        void onRemoveProject(repo.id);
                      }}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              );
            })
          )}

          <div className="crumb-pop-divider" />
          <button
            type="button"
            className="crumb-pop-action"
            onClick={() => setRepoMenuMode("picker")}
          >
            <FolderPlus size={14} />
            <span>
              {topic.projects.length === 0
                ? L("挂载工作目录…", "Attach folder…")
                : L("附挂参考目录…", "Attach reference folder…")}
            </span>
          </button>
        </div>
      )}

      {repoMenuMode === "picker" && (
        <FolderPickerPopover
          projects={projects}
          selectedPaths={attachedPaths}
          disabledPaths={attachedPaths}
          onSelectProject={async (p) => {
            await onAttachRefProject(p.id);
          }}
          onSelectPath={async (dirPath) => {
            await onAttachRefPath(dirPath);
          }}
          onClose={() => setRepoMenuMode("closed")}
        />
      )}
    </div>
  );
}
