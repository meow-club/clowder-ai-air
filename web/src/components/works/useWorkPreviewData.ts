import { useEffect, useMemo, useRef, useState } from "react";
import { hasPinnedWork } from "../../lib/approvalCard";
import {
  api,
  workHTMLPreviewUrl,
  workVersionRawUrl,
  type Work,
  type WorkCardRef,
  type WorkVersion,
} from "../../lib/api";
import { tr } from "../../lib/i18n";
import {
  deleteCached,
  deleteCachedByPrefix,
  fetchCached,
  getCached,
  setCached,
  VIEW_CACHE_KEYS,
} from "../../lib/viewCache";
import {
  createWorkDownloadController,
  workDownloadKey,
  type WorkDownloadState,
} from "../../lib/workDownload";
import { resolveWorkFileKind } from "../../lib/workFileKind";
import { buildWorkSyncKey, resolveWorkLiveSyncState } from "../../lib/workPreviewSync";
import { useContentProvider } from "../PluginViewFrame";
import { useRelayMediaUrl } from "../RelayImage";
import { workDetailCacheKey, workTextCacheKey } from "./workFormat";

const HTML_PROBE_MAX_BYTES = 2 * 1024 * 1024;

interface UseWorkPreviewDataArgs {
  workId: string;
  initialWork: Work | null;
  initialVersion?: number | null;
  hostId?: string;
  fallbackRef?: WorkCardRef;
  htmlMode: "preview" | "source";
  onWorkResolved?: (work: Work, version: number) => void;
  onWorkUpdated?: (work: Work) => void;
  onWorkDeleted?: (workId: string) => void;
}

export function useWorkPreviewData({
  workId,
  initialWork,
  initialVersion,
  hostId,
  fallbackRef,
  htmlMode,
  onWorkResolved,
  onWorkUpdated,
  onWorkDeleted,
}: UseWorkPreviewDataArgs) {
  const initialWorkRef = useRef<Work | null>(initialWork);
  initialWorkRef.current = initialWork;
  const fallbackRefRef = useRef<WorkCardRef | undefined>(fallbackRef);
  fallbackRefRef.current = fallbackRef;

  const seedWork = fallbackRef
    ? null
    : getCached<Work>(workDetailCacheKey(workId, hostId)) ?? initialWork ?? null;
  const [work, setWork] = useState<Work | null>(seedWork);
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<number | null>(
    initialVersion ?? seedWork?.latestVersion ?? null,
  );
  const [titleDraft, setTitleDraft] = useState(seedWork?.title ?? "");
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textLoading, setTextLoading] = useState(false);
  const [downloadState, setDownloadState] = useState<WorkDownloadState | null>(null);
  const downloadControllerRef = useRef<ReturnType<typeof createWorkDownloadController> | null>(null);
  const loadEpochRef = useRef(0);
  const textEpochRef = useRef(0);
  const prevScopeKeyRef = useRef("");
  const workRef = useRef<Work | null>(work);
  workRef.current = work;
  const selectedVersionRef = useRef<number | null>(selectedVersion);
  selectedVersionRef.current = selectedVersion;
  const titleDraftRef = useRef(titleDraft);
  titleDraftRef.current = titleDraft;

  const scopeKey = `${workId}:${initialVersion ?? ""}:${hostId ?? ""}:${fallbackRef?.workId ?? ""}:${fallbackRef?.version ?? ""}:${retry}`;
  const initialWorkSyncKey = buildWorkSyncKey(initialWork);

  useEffect(() => {
    const epoch = ++loadEpochRef.current;
    let cancelled = false;
    const pinned = fallbackRefRef.current;
    const isScopeChange = prevScopeKeyRef.current !== scopeKey;
    prevScopeKeyRef.current = scopeKey;

    if (isScopeChange) {
      const cached = pinned
        ? null
        : getCached<Work>(workDetailCacheKey(workId, hostId)) ?? initialWorkRef.current ?? null;
      if (cached) {
        setWork(cached);
        setTitleDraft(cached.title);
        setSelectedVersion(initialVersion ?? cached.latestVersion);
      } else {
        setWork(null);
      }
      setLoading(true);
      setError(null);
    } else if (!workRef.current) {
      setLoading(true);
    }

    void fetchCached(workDetailCacheKey(workId, hostId), () => api.getWork(workId, hostId), {
      force: Boolean(pinned || retry || !isScopeChange),
      bucketPrefix: VIEW_CACHE_KEYS.workDetailPrefix,
      maxBucketEntries: 24,
    })
      .then((res) => {
        if (cancelled || loadEpochRef.current !== epoch) return;
        if (pinned && !hasPinnedWork(res, pinned)) {
          setWork(null);
          setError(tr("原版本已失效", "Pinned version unavailable"));
          return;
        }
        const resolved = resolveWorkLiveSyncState({
          isScopeChange,
          prevWork: workRef.current,
          nextWork: res,
          curSelectedVersion: selectedVersionRef.current,
          curTitleDraft: titleDraftRef.current,
          initialVersion,
        });
        setWork(res);
        setError(null);
        setTitleDraft(resolved.nextTitleDraft);
        setSelectedVersion(resolved.nextSelectedVersion);
      })
      .catch((e) => {
        if (!cancelled && loadEpochRef.current === epoch && (isScopeChange || !workRef.current)) {
          setError(e instanceof Error ? e.message : String(e));
        }
      })
      .finally(() => {
        if (!cancelled && loadEpochRef.current === epoch) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [workId, initialVersion, retry, hostId, scopeKey, initialWorkSyncKey]);

  const versions = fallbackRef
    ? work?.versions?.filter((v) => v.version === initialVersion) ?? []
    : work?.versions ?? (work?.latest ? [work.latest] : []);

  const activeVer: WorkVersion | null = useMemo(() => {
    if (!versions.length) return null;
    if (selectedVersion != null) {
      const hit = versions.find((v) => v.version === selectedVersion);
      if (hit || initialVersion) return hit ?? null;
    }
    return versions[0];
  }, [versions, selectedVersion, initialVersion]);

  useEffect(() => {
    if (!loading && !error && work?.id === workId && activeVer) {
      onWorkResolved?.(work, activeVer.version);
    }
  }, [loading, error, work, workId, activeVer, onWorkResolved]);

  const media = useRelayMediaUrl(
    work && activeVer
      ? work.kind === "html" && htmlMode === "preview"
        ? workHTMLPreviewUrl(work.id, activeVer.version)
        : workVersionRawUrl(work.id, activeVer.version)
      : null,
    hostId,
    retry,
  );

  const activeWorkId = work?.id ?? "";
  const activeVersionNum = activeVer?.version ?? 0;
  const downloadScopeKey =
    activeWorkId && activeVersionNum > 0 ? workDownloadKey(activeWorkId, activeVersionNum) : "";

  useEffect(() => {
    setDownloadState(null);
    if (!downloadScopeKey) {
      downloadControllerRef.current = null;
      return;
    }
    const controller = createWorkDownloadController(
      activeWorkId,
      activeVersionNum,
      {
        downloadWorkVersion: (id, version) => api.downloadWorkVersion(id, version),
        revealWorkDownload: (id, version, index) => api.revealWorkDownload(id, version, index),
      },
      (next) => setDownloadState(next),
    );
    downloadControllerRef.current = controller;
    return () => {
      if (downloadControllerRef.current === controller) {
        downloadControllerRef.current = null;
      }
      controller.dispose();
    };
  }, [downloadScopeKey, activeWorkId, activeVersionNum]);

  const provider = useContentProvider(activeVer?.fileName);
  const docKind =
    work && work.kind === "doc" && activeVer
      ? resolveWorkFileKind(activeVer.fileName, activeVer.mimeType, Boolean(provider))
      : null;

  const shouldProbeHtml = Boolean(
    work &&
      activeVer &&
      work.kind === "html" &&
      htmlMode === "preview" &&
      activeVer.sizeBytes <= HTML_PROBE_MAX_BYTES,
  );
  const needsTextFetch = Boolean(
    work &&
      activeVer &&
      (docKind === "text" ||
        docKind === "markdown" ||
        (work.kind === "html" && (htmlMode === "source" || shouldProbeHtml))),
  );

  useEffect(() => {
    if (!work || !activeVer || !needsTextFetch || !media.resolvedUrl) {
      setTextContent(null);
      return;
    }
    const epoch = ++textEpochRef.current;
    let cancelled = false;
    const textKey = workTextCacheKey(work.id, activeVer.version, hostId);
    const cachedText = getCached<string>(textKey);
    if (cachedText !== undefined) {
      setTextContent(cachedText);
      setTextLoading(false);
      return;
    }
    setTextLoading(true);
    const url = media.resolvedUrl;
    const pinned = fallbackRefRef.current;
    void fetch(url)
      .then(async (res) => {
        if (!res.ok) throw new Error(tr(`加载失败 (${res.status})`, `Failed to load (${res.status})`));
        return res.text();
      })
      .then((txt) => {
        setCached(textKey, txt, {
          bucketPrefix: VIEW_CACHE_KEYS.workTextPrefix,
          maxBucketEntries: 24,
        });
        if (!cancelled && textEpochRef.current === epoch) setTextContent(txt);
      })
      .catch((e) => {
        if (!cancelled && textEpochRef.current === epoch) {
          if (pinned) {
            setError(e instanceof Error ? e.message : String(e));
            return;
          }
          const msg = e instanceof Error ? e.message : String(e);
          setTextContent(
            work.kind === "html" && htmlMode === "preview"
              ? null
              : tr(`加载内容失败：${msg}`, `Failed to load content: ${msg}`),
          );
        }
      })
      .finally(() => {
        if (!cancelled && textEpochRef.current === epoch) setTextLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    work?.id,
    activeVer?.version,
    needsTextFetch,
    media.resolvedUrl,
    hostId,
    retry,
    fallbackRef?.workId,
    fallbackRef?.version,
  ]);

  const commitTitle = async () => {
    if (!work) return;
    const next = titleDraft.trim();
    if (!next || next === work.title) {
      setTitleDraft(work.title);
      return;
    }
    try {
      const updated = await api.updateWorkTitle(work.id, next);
      setCached(workDetailCacheKey(work.id), updated, {
        bucketPrefix: VIEW_CACHE_KEYS.workDetailPrefix,
        maxBucketEntries: 24,
      });
      setWork(updated);
      setTitleDraft(updated.title);
      onWorkUpdated?.(updated);
    } catch {
      setTitleDraft(work.title);
    }
  };

  const deleteCurrentWork = async () => {
    if (!work) return;
    try {
      await api.deleteWork(work.id);
      deleteCached(workDetailCacheKey(work.id));
      deleteCachedByPrefix(`${VIEW_CACHE_KEYS.workTextPrefix}${work.id}:`);
      onWorkDeleted?.(work.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleDownloadClick = () => {
    void downloadControllerRef.current?.download();
  };

  const handleRevealClick = () => {
    void downloadControllerRef.current?.reveal();
  };

  return {
    work,
    loading,
    error,
    setError,
    retry,
    triggerRetry: () => setRetry((n) => n + 1),
    selectedVersion,
    setSelectedVersion,
    versions,
    activeVer,
    titleDraft,
    setTitleDraft,
    commitTitle,
    deleteCurrentWork,
    media,
    downloadState,
    handleDownloadClick,
    handleRevealClick,
    provider,
    docKind,
    shouldProbeHtml,
    textContent,
    textLoading,
  };
}
