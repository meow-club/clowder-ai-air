import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BrowsingWorktree } from "../components/WorktreePopover";
import { api, type ProjectWorktrees, type Topic } from "../lib/api";
import { tr } from "../lib/i18n";

export interface UseTopicWorktreesOptions {
  activeTopic: Topic | null;
  activeTopicId: string | null;
  creatingNewTopic: boolean;
  fsReconnectTick: number;
}

export function useTopicWorktrees({
  activeTopic,
  activeTopicId,
  creatingNewTopic,
  fsReconnectTick,
}: UseTopicWorktreesOptions) {
  const [worktreeRepos, setWorktreeRepos] = useState<ProjectWorktrees[]>([]);
  const [worktreesLoading, setWorktreesLoading] = useState(false);
  const [browseWorktree, setBrowseWorktree] = useState<BrowsingWorktree | null>(null);
  const worktreeRefreshTimerRef = useRef<number | null>(null);
  const worktreeTopicRef = useRef<string | null>(null);

  const loadWorktrees = useCallback(async (topicId: string | null, silent = false) => {
    if (!topicId) {
      setWorktreeRepos([]);
      return;
    }
    worktreeTopicRef.current = topicId;
    if (!silent) setWorktreesLoading(true);
    try {
      const repos = await api.getTopicWorktrees(topicId);
      if (worktreeTopicRef.current === topicId) {
        setWorktreeRepos(repos);
      }
    } catch {
      // keep last known worktree snapshot on transient errors
    } finally {
      if (!silent && worktreeTopicRef.current === topicId) {
        setWorktreesLoading(false);
      }
    }
  }, []);

  const scheduleWorktreeRefresh = useCallback(
    (topicId: string | null) => {
      if (!topicId) return;
      if (worktreeRefreshTimerRef.current !== null) {
        window.clearTimeout(worktreeRefreshTimerRef.current);
      }
      worktreeRefreshTimerRef.current = window.setTimeout(() => {
        worktreeRefreshTimerRef.current = null;
        void loadWorktrees(topicId, true);
      }, 450);
    },
    [loadWorktrees],
  );

  useEffect(() => {
    return () => {
      if (worktreeRefreshTimerRef.current !== null) {
        window.clearTimeout(worktreeRefreshTimerRef.current);
      }
    };
  }, []);

  const activeProjectPathsKey = useMemo(
    () => (activeTopic ? activeTopic.projects.map((p) => p.path).join("\0") : ""),
    [activeTopic],
  );

  useEffect(() => {
    setBrowseWorktree(null);
  }, [activeTopicId]);

  useEffect(() => {
    if (!activeTopic || creatingNewTopic || activeTopic.projects.length === 0) {
      worktreeTopicRef.current = null;
      setWorktreeRepos([]);
      return;
    }
    void loadWorktrees(activeTopic.id, false);
  }, [activeTopic?.id, activeProjectPathsKey, creatingNewTopic, fsReconnectTick, loadWorktrees]);

  const handleRemoveWorktrees = useCallback(
    async (projectId: string, paths: string[]): Promise<string | null> => {
      if (!activeTopic) return null;
      try {
        const res = await api.removeTopicWorktrees(activeTopic.id, { projectId, paths });
        setWorktreeRepos(res.repos);
        if (browseWorktree && res.removed.includes(browseWorktree.path)) {
          setBrowseWorktree(null);
        }
        if (res.failed && res.failed.length > 0) {
          return res.failed.map((f) => f.error).join("；");
        }
        return null;
      } catch (e) {
        return e instanceof Error
          ? e.message
          : tr("移除 worktree 失败", "Failed to remove worktree");
      }
    },
    [activeTopic, browseWorktree],
  );

  return {
    worktreeRepos,
    worktreesLoading,
    browseWorktree,
    setBrowseWorktree,
    worktreeTopicRef,
    loadWorktrees,
    scheduleWorktreeRefresh,
    handleRemoveWorktrees,
  };
}
