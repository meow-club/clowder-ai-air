import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  api,
  type FSSearchHit,
  type Project,
  type TreeEntry,
  type TreeListing,
} from "../../lib/api";
import { matchProjectRelativePath, parentDirOfPath } from "../../lib/fileRef";
import type { BrowsingWorktree } from "../WorktreePopover";
import { isPathUnderRoot, type PanelTab } from "./sceneUtils";

interface UseSceneFilesArgs {
  topicId: string;
  effectiveProjects: Project[];
  activeTab: PanelTab | "viewer";
  searchQuery: string;
  showHidden: boolean;
  watchClientId: string;
  fsReconnectTick: number;
  subscribeFSTree: (listener: (listing: TreeListing) => void) => () => void;
  revealTarget?: { path: string; seq: number } | null;
  browseWorktree?: BrowsingWorktree | null;
  sceneBodyRef: RefObject<HTMLDivElement | null>;
  onSwitchToFiles: () => void;
  onClearSearch: () => void;
  onEnableShowHidden: () => void;
  onOpenFile: (fileRef: string) => void;
}

export interface InlineCreateState {
  parentPath: string;
  isDir: boolean;
  name: string;
  error: string;
  busy: boolean;
}

export function useSceneFiles({
  topicId,
  effectiveProjects,
  activeTab,
  searchQuery,
  showHidden,
  watchClientId,
  fsReconnectTick,
  subscribeFSTree,
  revealTarget,
  browseWorktree,
  sceneBodyRef,
  onSwitchToFiles,
  onClearSearch,
  onEnableShowHidden,
  onOpenFile,
}: UseSceneFilesArgs) {
  const [expandedRepos, setExpandedRepos] = useState<Record<string, boolean>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [treeCache, setTreeCache] = useState<Record<string, TreeEntry[]>>({});
  const [loadingPaths, setLoadingPaths] = useState<Record<string, boolean>>({});
  const [treeErrors, setTreeErrors] = useState<Record<string, string>>({});
  const [selection, setSelection] = useState<{ path: string | null; isDir: boolean }>({
    path: null,
    isDir: false,
  });
  const [creating, setCreating] = useState<InlineCreateState | null>(null);
  const [searchState, setSearchState] = useState<{
    results: FSSearchHit[];
    loading: boolean;
    truncated: boolean;
  }>({ results: [], loading: false, truncated: false });

  const createInputRef = useRef<HTMLInputElement>(null);
  const pendingScrollPathRef = useRef<string | null>(null);
  const treeCacheRef = useRef(treeCache);
  treeCacheRef.current = treeCache;
  const searchSeqRef = useRef(0);
  const watchSeqRef = useRef(0);

  const selectPath = useCallback((path: string | null, isDir: boolean) => {
    setSelection({ path, isDir });
  }, []);

  useEffect(() => {
    if (browseWorktree) {
      onSwitchToFiles();
      onClearSearch();
      setSelection({ path: null, isDir: false });
    }
  }, [browseWorktree?.path]);

  useEffect(() => {
    onClearSearch();
    setSelection({ path: null, isDir: false });
    setCreating(null);
  }, [topicId]);

  useEffect(() => {
    if (creating) {
      createInputRef.current?.focus();
    }
  }, [creating?.parentPath, creating?.isDir]);

  const applyTreeListings = useCallback((listings: TreeListing[]) => {
    if (listings.length === 0) return;
    setTreeCache((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const listing of listings) {
        if (!listing.error) {
          next[listing.path] = listing.entries;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setTreeErrors((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const listing of listings) {
        if (listing.error) {
          if (next[listing.path] !== listing.error) {
            next[listing.path] = listing.error;
            changed = true;
          }
        } else if (next[listing.path]) {
          delete next[listing.path];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  useEffect(() => {
    return subscribeFSTree((listing) => {
      applyTreeListings([listing]);
    });
  }, [subscribeFSTree, applyTreeListings]);

  const watchedDirs = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const walk = (dirPath: string) => {
      if (!dirPath || seen.has(dirPath)) return;
      seen.add(dirPath);
      out.push(dirPath);
      const entries = treeCache[dirPath];
      if (!entries) return;
      for (const entry of entries) {
        if (entry.isDir && expandedDirs[entry.path]) {
          walk(entry.path);
        }
      }
    };
    for (const p of effectiveProjects) {
      if (expandedRepos[p.path] !== false) {
        walk(p.path);
      }
    }
    out.sort();
    return out;
  }, [effectiveProjects, expandedRepos, expandedDirs, treeCache]);

  const watchedDirsKey = watchedDirs.join("\0");

  useEffect(() => {
    if (!watchClientId) return;
    const seq = ++watchSeqRef.current;
    const paths = watchedDirsKey ? watchedDirsKey.split("\0") : [];
    let cancelled = false;

    const uncached = paths.filter((p) => !treeCacheRef.current[p]);
    if (uncached.length > 0) {
      setLoadingPaths((prev) => {
        const next = { ...prev };
        for (const p of uncached) next[p] = true;
        return next;
      });
    }

    void api
      .setTopicFSWatch(topicId, watchClientId, paths)
      .then((trees) => {
        if (cancelled || watchSeqRef.current !== seq) return;
        applyTreeListings(Object.values(trees));
      })
      .catch((e) => {
        if (cancelled || watchSeqRef.current !== seq) return;
        const msg = e instanceof Error ? e.message : String(e);
        setTreeErrors((prev) => {
          const next = { ...prev };
          for (const p of uncached) {
            if (!treeCacheRef.current[p]) next[p] = msg;
          }
          return next;
        });
      })
      .finally(() => {
        if (uncached.length === 0) return;
        setLoadingPaths((prev) => {
          const next = { ...prev };
          for (const p of uncached) delete next[p];
          return next;
        });
      });

    return () => {
      cancelled = true;
    };
  }, [topicId, watchClientId, watchedDirsKey, fsReconnectTick, applyTreeListings]);

  useEffect(() => {
    if (!watchClientId) return;
    const tid = topicId;
    const cid = watchClientId;
    return () => {
      void api.setTopicFSWatch(tid, cid, []).catch(() => {});
    };
  }, [topicId, watchClientId]);

  useEffect(() => {
    if (activeTab !== "files") return;
    const q = searchQuery.trim();
    if (!q || effectiveProjects.length === 0) {
      setSearchState({ results: [], loading: false, truncated: false });
      return;
    }

    const seq = ++searchSeqRef.current;
    let cancelled = false;
    setSearchState((prev) => ({ ...prev, loading: true }));
    const timer = window.setTimeout(() => {
      void api
        .searchTopicFS(topicId, q, showHidden, browseWorktree?.path)
        .then((res) => {
          if (cancelled || searchSeqRef.current !== seq) return;
          setSearchState({
            results: res.results,
            loading: false,
            truncated: Boolean(res.truncated),
          });
        })
        .catch(() => {
          if (!cancelled && searchSeqRef.current === seq) {
            setSearchState({ results: [], loading: false, truncated: false });
          }
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeTab, searchQuery, showHidden, topicId, effectiveProjects.length, browseWorktree?.path]);

  useEffect(() => {
    if (!revealTarget?.path) return;
    const matched = matchProjectRelativePath(revealTarget.path, effectiveProjects);
    if (!matched) return;
    onSwitchToFiles();
    onClearSearch();
    setExpandedRepos((prev) => ({ ...prev, [matched.project.path]: true }));

    const sep =
      matched.project.path.includes("\\") && !matched.project.path.includes("/") ? "\\" : "/";
    const parts = matched.relPath.split("/").filter(Boolean);
    const dirsToOpen: Record<string, boolean> = {};
    let acc = matched.project.path.replace(/[\\/]+$/, "");
    for (let i = 0; i < parts.length - 1; i++) {
      acc = `${acc}${sep}${parts[i]}`;
      dirsToOpen[acc] = true;
    }
    if (parts.length > 0 && parts.some((p) => p.startsWith("."))) {
      onEnableShowHidden();
    }
    if (Object.keys(dirsToOpen).length > 0) {
      setExpandedDirs((prev) => ({ ...prev, ...dirsToOpen }));
    }
    setSelection({ path: matched.absPath, isDir: matched.relPath === "" });
    pendingScrollPathRef.current = matched.absPath;
  }, [revealTarget, effectiveProjects]);

  useEffect(() => {
    const target = pendingScrollPathRef.current;
    if (!target || !sceneBodyRef.current) return;
    const rows = sceneBodyRef.current.querySelectorAll<HTMLElement>("[data-tree-path]");
    for (const row of rows) {
      if (row.dataset.treePath === target) {
        row.scrollIntoView({ block: "center", behavior: "smooth" });
        pendingScrollPathRef.current = null;
        break;
      }
    }
  }, [treeCache, expandedDirs, selection.path, revealTarget, sceneBodyRef]);

  const resolveCreateParent = useCallback((): string | null => {
    if (effectiveProjects.length === 0) return null;
    if (selection.path) {
      for (const proj of effectiveProjects) {
        if (isPathUnderRoot(selection.path, proj.path)) {
          return selection.isDir
            ? selection.path
            : parentDirOfPath(selection.path) || proj.path;
        }
      }
    }
    return effectiveProjects[0].path;
  }, [effectiveProjects, selection.path, selection.isDir]);

  const startInlineCreate = useCallback(
    (isDir: boolean) => {
      const parentPath = resolveCreateParent();
      if (!parentPath) return;
      onSwitchToFiles();
      onClearSearch();
      setCreating({ parentPath, isDir, name: "", error: "", busy: false });

      const ownerRepo = effectiveProjects.find((p) => isPathUnderRoot(parentPath, p.path));
      if (ownerRepo) {
        setExpandedRepos((prev) => ({ ...prev, [ownerRepo.path]: true }));
        if (parentPath !== ownerRepo.path) {
          setExpandedDirs((prev) => ({ ...prev, [parentPath]: true }));
        }
      }
    },
    [resolveCreateParent, effectiveProjects, onSwitchToFiles, onClearSearch],
  );

  const submitInlineCreate = useCallback(async () => {
    if (!creating || creating.busy) return;
    const trimmed = creating.name.trim();
    if (!trimmed) {
      setCreating(null);
      return;
    }
    setCreating((prev) => (prev ? { ...prev, busy: true, error: "" } : null));
    try {
      const res = await api.createTopicFS(topicId, {
        parentPath: creating.parentPath,
        name: trimmed,
        isDir: creating.isDir,
      });
      setCreating(null);
      setSelection({ path: res.entry.path, isDir: res.entry.isDir });

      const listing = await api.listTree(creating.parentPath, true);
      applyTreeListings([listing]);
      if (res.entry.isDir) {
        setExpandedDirs((prev) => ({ ...prev, [res.entry.path]: true }));
      } else {
        onOpenFile(res.entry.path);
      }
    } catch (e) {
      setCreating((prev) =>
        prev
          ? { ...prev, busy: false, error: e instanceof Error ? e.message : String(e) }
          : null,
      );
    }
  }, [creating, topicId, applyTreeListings, onOpenFile]);

  const toggleDir = useCallback((dirPath: string) => {
    setSelection({ path: dirPath, isDir: true });
    setExpandedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }));
  }, []);

  const toggleRepo = useCallback((repoPath: string, currentlyOpen: boolean) => {
    setSelection({ path: repoPath, isDir: true });
    setExpandedRepos((prev) => ({ ...prev, [repoPath]: !currentlyOpen }));
  }, []);

  const revealDirInTree = useCallback(
    (hit: FSSearchHit) => {
      const repo = effectiveProjects.find((p) => p.id === hit.repoId) ?? effectiveProjects[0];
      if (!repo) return;
      onClearSearch();
      setExpandedRepos((prev) => ({ ...prev, [repo.path]: true }));

      const sep = repo.path.includes("\\") && !repo.path.includes("/") ? "\\" : "/";
      const parts = hit.relPath.replace(/\\/g, "/").split("/").filter(Boolean);
      const dirsToOpen: Record<string, boolean> = {};
      let acc = repo.path.replace(/[\\/]+$/, "");
      for (const part of parts) {
        acc = `${acc}${sep}${part}`;
        dirsToOpen[acc] = true;
      }
      setExpandedDirs((prev) => ({ ...prev, ...dirsToOpen }));
      setSelection({ path: hit.path, isDir: true });
      pendingScrollPathRef.current = hit.path;
    },
    [effectiveProjects, onClearSearch],
  );

  const refreshFiles = useCallback(async () => {
    const paths = watchedDirsKey ? watchedDirsKey.split("\0") : [];
    if (watchClientId && paths.length > 0) {
      const trees = await api.setTopicFSWatch(topicId, watchClientId, paths);
      applyTreeListings(Object.values(trees));
    }
  }, [watchedDirsKey, watchClientId, topicId, applyTreeListings]);

  return {
    expandedRepos,
    expandedDirs,
    treeCache,
    loadingPaths,
    treeErrors,
    selectedPath: selection.path,
    selectPath,
    creating,
    setCreating,
    createInputRef,
    searchResults: searchState.results,
    searchLoading: searchState.loading,
    searchTruncated: searchState.truncated,
    startInlineCreate,
    submitInlineCreate,
    toggleDir,
    toggleRepo,
    revealDirInTree,
    refreshFiles,
  };
}
