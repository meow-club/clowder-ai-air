import { canSaveSource, previewFileName, publishError } from "../lib/saveWork";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { BookmarkPlus } from "lucide-react";
import { tr, useI18n } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import type { Work } from "../lib/api";

type Source = { src: string; name: string } | { html: string; name: string; title?: string };
type Save = (source: Source) => void;
const SaveContext = createContext<Save | null>(null);

async function publishPreview(topicId: string, source: Source) {
  let blob: Blob;
  if ("html" in source) {
    blob = new Blob([source.html], { type: "text/html" });
  } else {
    const url = relayClient.isRemoteMode() && source.src.startsWith("/api/")
      ? await relayClient.fetchBlobUrl(source.src) : source.src;
    const res = await fetch(url);
    if (!res.ok) throw new Error(tr("读取文件失败 ", "Failed to read file ") + res.status);
    blob = await res.blob();
  }
  const body = new FormData();
  body.append("topicId", topicId);
  body.append("slug", "saved-" + crypto.getRandomValues(new Uint32Array(4)).join("-"));
  body.append("silent", "1");
  if ("html" in source && source.title?.trim()) body.append("title", source.title.trim());
  body.append("file", blob, previewFileName(source.name, blob.type));
  const init = { method: "POST", body };
  const res = relayClient.isRemoteMode()
    ? await relayClient.request("/api/v1/works", init)
    : await fetch("/api/v1/works", init);
  if (!res.ok) throw new Error(publishError(res.status, await res.text()));
  const result = await res.json() as { work: Work; error?: string };
  return result.work;
}

export function SaveWorkProvider({ topicId, open, children }: {
  topicId: string; open: (id: string) => void; children: ReactNode;
}) {
  const { L } = useI18n();
  const busy = useRef<symbol | null>(null);
  const [notice, setNotice] = useState<{ text: string; id?: string; error?: boolean }>();
  useLayoutEffect(() => {
    busy.current = null;
    setNotice(undefined);
  }, [topicId]);
  useEffect(() => {
    if (!notice || busy.current) return;
    const timer = window.setTimeout(() => setNotice(undefined), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const save: Save = async source => {
    if (busy.current) return;
    const request = Symbol();
    busy.current = request;
    setNotice({ text: L("正在保存…", "Saving…") });
    try {
      const work = await publishPreview(topicId, source);
      if (busy.current !== request) return;
      setNotice({ text: L("已存为作品，点击查看", "Saved as work, click to view"), id: work.id });
    } catch (err) {
      if (busy.current !== request) return;
      setNotice({ text: L("保存失败 ", "Save failed ") + (err instanceof Error ? err.message : String(err)), error: true });
    } finally {
      if (busy.current === request) busy.current = null;
    }
  };
  return <SaveContext.Provider value={save}>
    {children}
    {notice && createPortal(
      <div role="status" className={"file-ctx-toast save-work-notice" + (notice.error ? " is-error" : "")}>
        {notice.id ? <button type="button" onClick={() => open(notice.id!)}>{notice.text}</button> : notice.text}
      </div>, document.body)}
  </SaveContext.Provider>;
}

export function SaveWorkButton({ source, className, close, iconSize = 14, label }: {
  source: Source; className: string; close?: () => void; iconSize?: number; label?: boolean;
}) {
  const { L } = useI18n();
  const save = useContext(SaveContext);
  if (!save || ("src" in source && !canSaveSource(source.src, window.location.origin))) return null;
  const text = L("存为作品", "Save as work");
  return <button type="button" className={className} title={text} aria-label={text}
    role={close ? "menuitem" : undefined}
    onClick={e => { e.stopPropagation(); close?.(); save(source); }}>
    <BookmarkPlus size={iconSize} className={close ? "file-ctx-ico" : undefined} />
    {(close || label) && <span>{text}</span>}
  </button>;
}
