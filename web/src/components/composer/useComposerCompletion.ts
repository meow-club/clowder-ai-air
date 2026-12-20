import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";
import {
  api,
  type Agent,
  type DetectedHarness,
  type TopicFileSearchHit,
  type Work,
} from "../../lib/api";
import {
  applyCompletionReplacement,
  detectCompletionTrigger,
  filterAndRankMentions,
  type CompletionKind,
} from "../../lib/composerCompletion";
import type { TopicDraft } from "../../lib/draftStore";
import { useI18n } from "../../lib/i18n";
import { findCatCafePreset, useUIStyle } from "../../lib/uiStyle";
import { formatWorkToken, pickRecentWorks } from "../../lib/works";
import { resolveFormattedAgentRuntime } from "../AgentAvatar";
import type { RichComposerHandle } from "../RichComposerInput";
import { getModeTags } from "./composerUtils";

export interface MentionCandidate {
  id: string;
  handle: string;
  label: string;
  aliases: string[];
  sub: string;
  subModel: string;
  subEffort: string;
  subEffortTier: ReturnType<typeof resolveFormattedAgentRuntime>["effortTier"];
  subEffortOverridden: boolean;
  agent: Agent | undefined;
}

export type HashCandidate =
  | { kind: "work"; id: string; work: Work }
  | { kind: "file"; id: string; hit: TopicFileSearchHit }
  | { kind: "tag"; id: string; tag: string; label: string; sub: string };

interface UseComposerCompletionArgs {
  variant: "chat" | "draft";
  topicId?: string;
  hasProjects: boolean;
  draftText: string;
  draftRef: MutableRefObject<TopicDraft>;
  selection: { start: number; end: number };
  setSelection: (next: { start: number; end: number }) => void;
  isFocused: boolean;
  setIsFocused: (focused: boolean) => void;
  availAgents: Agent[];
  harnesses: DetectedHarness[];
  agentEfforts?: Record<string, string>;
  works: readonly Work[];
  editorRef: RefObject<RichComposerHandle | null>;
  composingRef: MutableRefObject<boolean>;
  onDraftChange: (next: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => void;
  onClearSendError: () => void;
}

export function useComposerCompletion({
  variant,
  topicId,
  hasProjects,
  draftText,
  draftRef,
  selection,
  setSelection,
  isFocused,
  setIsFocused,
  availAgents,
  harnesses,
  agentEfforts,
  works,
  editorRef,
  composingRef,
  onDraftChange,
  onClearSendError,
}: UseComposerCompletionArgs) {
  const { presets } = useUIStyle();
  const { L } = useI18n();
  const [activeIdx, setActiveIdx] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [fileHits, setFileHits] = useState<TopicFileSearchHit[]>([]);

  const popoverRef = useRef<HTMLDivElement>(null);
  const fileSearchSeqRef = useRef(0);
  const pendingCaretRef = useRef<{ expectedText: string; caret: number } | null>(null);
  const pendingComposeCommitRef = useRef<{
    kind: CompletionKind;
    triggerStart: number;
    needsLeadingSpace: boolean;
    replacement: string;
    matchStrings: string[];
  } | null>(null);
  const pendingComposeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (pendingComposeTimerRef.current !== null) {
        window.clearTimeout(pendingComposeTimerRef.current);
      }
    };
  }, []);

  useLayoutEffect(() => {
    const pending = pendingCaretRef.current;
    if (!pending) return;
    pendingCaretRef.current = null;
    const el = editorRef.current;
    if (!el || el.value !== pending.expectedText) return;
    const clamped = Math.max(0, Math.min(pending.caret, el.value.length));
    el.setSelectionRange(clamped, clamped, { focus: true });
    setSelection({ start: clamped, end: clamped });
    setIsFocused(true);
  }, [draftText, editorRef, setSelection, setIsFocused]);

  const activeTrigger = useMemo(() => {
    if (!isFocused) return null;
    return detectCompletionTrigger(draftText, selection.start, selection.end);
  }, [isFocused, draftText, selection.start, selection.end]);

  const triggerKey = activeTrigger ? `${activeTrigger.kind}:${activeTrigger.start}` : null;
  const effectiveTrigger = activeTrigger && triggerKey !== dismissedKey ? activeTrigger : null;

  useEffect(() => {
    if (triggerKey === null || (dismissedKey !== null && dismissedKey !== triggerKey)) {
      setDismissedKey(null);
    }
  }, [triggerKey, dismissedKey]);

  const mentionQuery = effectiveTrigger?.kind === "mention" ? effectiveTrigger.query : null;
  const hashQuery = effectiveTrigger?.kind === "hash" ? effectiveTrigger.query : null;

  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (mentionQuery === null) return [];
    const specials =
      variant === "chat"
        ? [
            {
              id: "__all__",
              handle: "all",
              label: L("全体可用成员", "All available members"),
              sub: L("并行响应", "Parallel reply"),
              agent: undefined as Agent | undefined,
            },
            {
              id: "__topic__",
              handle: "topic",
              label: L("本话题参与者", "Topic participants"),
              sub: L("帖内协作", "In-topic collaboration"),
              agent: undefined as Agent | undefined,
            },
          ]
        : [
            {
              id: "__all__",
              handle: "all",
              label: L("全体可用成员", "All available members"),
              sub: L("并行响应", "Parallel reply"),
              agent: undefined as Agent | undefined,
            },
          ];
    const items: MentionCandidate[] = [
      ...availAgents.map((a) => {
        const extraAliases: string[] = [];
        if (!a.customName) {
          const preset = findCatCafePreset(presets, a.adapter);
          if (preset) {
            extraAliases.push(
              preset.nickname,
              ...(preset.nicknameZh ? [preset.nicknameZh] : []),
              ...(preset.nicknameEn ? [preset.nicknameEn] : []),
              preset.minimalName,
              preset.adapter,
            );
          }
        }
        const spec = resolveFormattedAgentRuntime(a, harnesses, agentEfforts?.[a.id]);
        return {
          id: a.id,
          handle: a.name,
          label: a.displayName,
          aliases: [...(a.aliases ?? []), ...extraAliases],
          sub: spec.fullText,
          subModel: spec.shortModelPart,
          subEffort: spec.effortPart,
          subEffortTier: spec.effortTier,
          subEffortOverridden: spec.effortSource === "topic",
          agent: a,
        };
      }),
      ...specials.map((s) => ({
        ...s,
        aliases: [] as string[],
        subModel: s.sub,
        subEffort: "",
        subEffortTier: null,
        subEffortOverridden: false,
      })),
    ];
    return filterAndRankMentions(items, mentionQuery);
  }, [mentionQuery, availAgents, variant, presets, harnesses, agentEfforts, L]);

  useEffect(() => {
    if (hashQuery === null || !topicId || !hasProjects) {
      setFileHits([]);
      return;
    }
    const seq = ++fileSearchSeqRef.current;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void api
        .searchTopicFiles(topicId, hashQuery, 14)
        .then((hits) => {
          if (!cancelled && fileSearchSeqRef.current === seq) setFileHits(hits);
        })
        .catch(() => {
          if (!cancelled && fileSearchSeqRef.current === seq) setFileHits([]);
        });
    }, 110);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [hashQuery, topicId, hasProjects]);

  const hashCandidates = useMemo<HashCandidate[]>(() => {
    if (hashQuery === null) return [];
    const qLower = hashQuery.trim().toLowerCase();
    const out: HashCandidate[] = [];

    if (works.length > 0) {
      const topicWorks = topicId ? works.filter((w) => w.topicId === topicId) : [];
      const otherWorks = topicId ? works.filter((w) => w.topicId !== topicId) : works;
      const ordered = [
        ...pickRecentWorks(topicWorks, topicWorks.length),
        ...pickRecentWorks(otherWorks, otherWorks.length),
      ];
      const matchedWorks = qLower
        ? ordered
            .filter(
              (w) =>
                w.title.toLowerCase().includes(qLower) ||
                w.slug.toLowerCase().includes(qLower) ||
                (w.latest?.fileName ?? "").toLowerCase().includes(qLower),
            )
            .slice(0, 6)
        : topicWorks.length > 0
          ? pickRecentWorks(topicWorks, 4)
          : pickRecentWorks(ordered, 3);
      for (const work of matchedWorks) {
        out.push({ kind: "work", id: `w:${work.id}`, work });
      }
    }

    for (const hit of fileHits) {
      out.push({ kind: "file", id: `f:${hit.path}`, hit });
    }
    for (const t of getModeTags(L)) {
      if (!qLower || t.tag.includes(qLower) || t.label.toLowerCase().includes(qLower)) {
        out.push({ kind: "tag", id: `t:${t.tag}`, ...t });
      }
    }
    return out;
  }, [hashQuery, fileHits, works, topicId, L]);

  const activeKind: CompletionKind | null =
    mentionCandidates.length > 0 ? "mention" : hashCandidates.length > 0 ? "hash" : null;
  const activeCount =
    activeKind === "mention"
      ? mentionCandidates.length
      : activeKind === "hash"
        ? hashCandidates.length
        : 0;
  const safeActiveIdx = activeCount > 0 ? Math.min(activeIdx, activeCount - 1) : 0;
  const showUnmatchedMentionHint =
    effectiveTrigger?.kind === "mention" &&
    mentionQuery !== null &&
    mentionQuery.trim().length > 0 &&
    mentionCandidates.length === 0;

  useEffect(() => {
    setActiveIdx(0);
  }, [effectiveTrigger?.kind, effectiveTrigger?.start, effectiveTrigger?.query]);

  useEffect(() => {
    const pop = popoverRef.current;
    if (!pop || !activeKind) return;
    const selected = pop.querySelector<HTMLElement>(".mention-item.is-selected");
    selected?.scrollIntoView({ block: "nearest" });
  }, [safeActiveIdx, activeKind]);

  const applyReplacementToText = useCallback(
    (
      liveText: string,
      liveStart: number,
      liveEnd: number,
      opts: {
        kind: CompletionKind;
        triggerStart: number;
        needsLeadingSpace: boolean;
        replacement: string;
        matchStrings: string[];
      },
    ) => {
      let trig = detectCompletionTrigger(liveText, liveStart, liveEnd);
      if (!trig || trig.kind !== opts.kind) {
        const triggerChar = opts.kind === "mention" ? "@" : "#";
        if (
          opts.triggerStart >= 0 &&
          opts.triggerStart < liveText.length &&
          liveText[opts.triggerStart] === triggerChar &&
          liveStart >= opts.triggerStart + 1
        ) {
          trig = {
            kind: opts.kind,
            start: opts.triggerStart,
            end: liveStart,
            query: liveText.slice(opts.triggerStart + 1, liveStart),
            tail: "",
            needsLeadingSpace: opts.needsLeadingSpace,
          };
        }
      }
      if (!trig) return;

      const { text: nextText, caret: nextCaret } = applyCompletionReplacement(
        liveText,
        trig,
        opts.replacement,
        opts.matchStrings,
      );
      pendingCaretRef.current = { expectedText: nextText, caret: nextCaret };
      onClearSendError();
      onDraftChange((prev) => ({ ...prev, text: nextText }));
    },
    [onDraftChange, onClearSendError],
  );

  const commitCompletion = useCallback(
    (kind: CompletionKind, replacement: string, matchStrings: string[]) => {
      if (!effectiveTrigger || effectiveTrigger.kind !== kind) return;
      const opts = {
        kind,
        triggerStart: effectiveTrigger.start,
        needsLeadingSpace: effectiveTrigger.needsLeadingSpace,
        replacement,
        matchStrings,
      };
      const el = editorRef.current;

      if (composingRef.current && el) {
        pendingComposeCommitRef.current = opts;
        el.blur();
        if (pendingComposeTimerRef.current !== null) {
          window.clearTimeout(pendingComposeTimerRef.current);
        }
        pendingComposeTimerRef.current = window.setTimeout(() => {
          pendingComposeTimerRef.current = null;
          const pending = pendingComposeCommitRef.current;
          if (!pending) return;
          pendingComposeCommitRef.current = null;
          composingRef.current = false;
          const target = editorRef.current;
          if (!target) return;
          const liveSel = target.getSelection();
          applyReplacementToText(target.value, liveSel.start, liveSel.end, pending);
        }, 0);
        return;
      }

      const liveText = el ? el.value : draftRef.current.text;
      const liveSel = el ? el.getSelection() : selection;
      applyReplacementToText(liveText, liveSel.start, liveSel.end, opts);
    },
    [effectiveTrigger, selection, applyReplacementToText, editorRef, composingRef, draftRef],
  );

  const applyMentionCandidate = useCallback(
    (item: MentionCandidate) => {
      commitCompletion("mention", `@${item.handle}`, [item.handle, item.label, ...item.aliases]);
    },
    [commitCompletion],
  );

  const applyHashCandidate = useCallback(
    (cand: HashCandidate) => {
      if (cand.kind === "work") {
        const token = formatWorkToken(cand.work.slug, cand.work.latestVersion);
        if (!token) return;
        commitCompletion("hash", token, [
          cand.work.slug,
          cand.work.title,
          cand.work.latest?.fileName ?? "",
        ]);
      } else if (cand.kind === "file") {
        const parts = cand.hit.relPath.split("/");
        const fileName = parts[parts.length - 1] ?? cand.hit.relPath;
        commitCompletion("hash", `\`${cand.hit.projectName}/${cand.hit.relPath}\``, [
          cand.hit.relPath,
          fileName,
          `${cand.hit.projectName}/${cand.hit.relPath}`,
        ]);
      } else {
        commitCompletion("hash", `#${cand.tag}`, [cand.tag, cand.label]);
      }
    },
    [commitCompletion],
  );

  return {
    popoverRef,
    triggerKey,
    setDismissedKey,
    activeKind,
    activeCount,
    safeActiveIdx,
    setActiveIdx,
    mentionCandidates,
    hashCandidates,
    showUnmatchedMentionHint,
    applyMentionCandidate,
    applyHashCandidate,
  };
}
