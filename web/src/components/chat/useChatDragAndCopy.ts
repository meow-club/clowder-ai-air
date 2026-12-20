import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type MutableRefObject,
  type RefObject,
} from "react";
import type { Message } from "../../lib/api";
import { subscribeDesktopFilesDropped, supportsDesktopFileDrop } from "../../lib/desktopBridge";
import { insertDraftInlineTokens, updateTopicDraft } from "../../lib/draftStore";
import { useI18n } from "../../lib/i18n";
import {
  copyImageUrlToClipboard,
  fetchAttachmentsAsFiles,
  formatUserMessageCopyText,
  getUserPrimaryCopyMode,
  writeTextToClipboard,
} from "../../lib/messageCopy";
import { CLOWDER_FILE_REF_MIME, extractDroppedFiles, type ComposerHandle } from "../Composer";

function detectDragMode(dt: DataTransfer): "none" | "files" | "ref" {
  const types = Array.from(dt.types);
  if (types.includes(CLOWDER_FILE_REF_MIME)) return "ref";
  if (types.includes("Files")) return "files";
  return "none";
}

export function useChatDragAndCopy({
  topicId,
  topicIdRef,
  composerRef,
}: {
  topicId: string;
  topicIdRef: MutableRefObject<string>;
  composerRef: RefObject<ComposerHandle | null>;
}) {
  const { L } = useI18n();
  const [dragMode, setDragMode] = useState<"none" | "files" | "ref">("none");
  const [dropNotice, setDropNotice] = useState("");
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);

  const dragDepthRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setDropNotice("");
    setDragMode("none");
    dragDepthRef.current = 0;
  }, [topicId]);

  useEffect(() => {
    if (!supportsDesktopFileDrop()) return;
    return subscribeDesktopFilesDropped((ev) => {
      if (ev.target && ev.target !== "chat") return;
      if (ev.items.length === 0) return;
      dragDepthRef.current = 0;
      setDragMode("none");
      setDropNotice("");
      composerRef.current?.insertLocalPaths(ev.items);
      window.requestAnimationFrame(() => {
        composerRef.current?.focus();
      });
    });
  }, [composerRef]);

  const handleFillComposer = useCallback(
    (text: string) => {
      updateTopicDraft(topicIdRef.current, (prev) => {
        const curr = prev.text;
        const next =
          curr && !curr.endsWith("\n") && !curr.endsWith(" ")
            ? `${curr}\n${text}`
            : `${curr}${text}`;
        return { ...prev, text: next };
      });
    },
    [topicIdRef],
  );

  const handleQuoteFile = useCallback(
    (refText: string) => {
      const handledLive = insertDraftInlineTokens(topicIdRef.current, [refText]);
      if (!handledLive) {
        window.requestAnimationFrame(() => {
          composerRef.current?.focus();
        });
      }
    },
    [topicIdRef, composerRef],
  );

  const flashCopiedMsg = useCallback((msgId: string) => {
    setCopiedMsgId(msgId);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedMsgId((curr) => (curr === msgId ? null : curr));
    }, 1200);
  }, []);

  const handleCopyContent = useCallback(
    (msgId: string, text: string) => {
      void writeTextToClipboard(text).then((ok) => {
        if (ok) flashCopiedMsg(msgId);
      });
    },
    [flashCopiedMsg],
  );

  const handleCopyUserMessage = useCallback(
    (m: Message) => {
      const mode = getUserPrimaryCopyMode(m.content, m.attachments);
      if (mode === "none") return;
      void (async () => {
        let ok = false;
        if (mode === "single-image" && m.attachments?.[0]?.url) {
          try {
            ok = await copyImageUrlToClipboard(m.attachments[0].url);
          } catch {
            ok = false;
          }
        }
        if (!ok) {
          const text = formatUserMessageCopyText(m.content, m.attachments);
          ok = await writeTextToClipboard(text);
        }
        if (ok) flashCopiedMsg(m.id);
      })();
    },
    [flashCopiedMsg],
  );

  const handleReuseUserMessage = useCallback(
    (m: Message) => {
      if (m.content.trim()) {
        handleFillComposer(m.content);
      }
      const atts = m.attachments ?? [];
      if (atts.length > 0) {
        void fetchAttachmentsAsFiles(atts).then(({ files, fallbackPaths }) => {
          if (files.length > 0) {
            composerRef.current?.addFiles(files);
          }
          if (fallbackPaths.length > 0) {
            composerRef.current?.insertLocalPaths(fallbackPaths);
          }
          composerRef.current?.focus();
        });
      } else {
        composerRef.current?.focus();
      }
    },
    [handleFillComposer, composerRef],
  );

  const dragHandlers = {
    onDragEnter: (e: DragEvent<HTMLElement>) => {
      const mode = detectDragMode(e.dataTransfer);
      if (mode === "none") return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragMode(mode);
    },
    onDragOver: (e: DragEvent<HTMLElement>) => {
      const mode = detectDragMode(e.dataTransfer);
      if (mode === "none") return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (e: DragEvent<HTMLElement>) => {
      const mode = detectDragMode(e.dataTransfer);
      if (mode === "none") return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDragMode("none");
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      const mode = detectDragMode(e.dataTransfer);
      if (mode === "none") return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragMode("none");
      if (mode === "ref") {
        const refText = e.dataTransfer.getData(CLOWDER_FILE_REF_MIME);
        if (refText) handleQuoteFile(refText);
        return;
      }
      if (supportsDesktopFileDrop()) {
        return;
      }
      const { files, skippedDirs } = extractDroppedFiles(e.dataTransfer);
      if (skippedDirs > 0) {
        setDropNotice(
          L(
            "浏览器无法读取拖入的文件夹路径，请复制文件夹后粘贴，或使用桌面端直接拖入",
            "Browser cannot read dropped folder paths — copy and paste the folder path, or drag it in the desktop app",
          ),
        );
      }
      if (files.length > 0) {
        composerRef.current?.addFiles(files);
      }
    },
  };

  return {
    dragMode,
    dropNotice,
    setDropNotice,
    copiedMsgId,
    handleFillComposer,
    handleQuoteFile,
    handleCopyContent,
    handleCopyUserMessage,
    handleReuseUserMessage,
    dragHandlers,
  };
}
