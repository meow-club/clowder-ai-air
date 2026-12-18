import {
  ArrowUpRight, FileCode2, FileImage, FileSpreadsheet, FileText, Film, Music, Presentation,
} from "lucide-react";
import type { Work, WorkCardRef } from "../lib/api";
import "./MessageWorkCard.css";

export type OpenWork = (workId: string, version?: number, ref?: WorkCardRef) => void;

interface MessageWorkCardProps {
  workRef: WorkCardRef;
  work?: Work;
  publisherName?: string;
  onOpenWork: OpenWork;
}

function workFormat({ fileName, kind }: WorkCardRef) {
  const ext = fileName.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "doc": case "docx": return ["Word", FileText, "blue"] as const;
    case "ppt": case "pptx": return ["PPT", Presentation, "amber"] as const;
    case "xls": case "xlsx": case "csv": return ["Excel", FileSpreadsheet, "green"] as const;
    case "pdf": return ["PDF", FileText, "danger"] as const;
    case "html": case "htm": return ["HTML", FileCode2, "blue"] as const;
  }
  if (kind === "image") return ["图片", FileImage, "green"] as const;
  if (kind === "media") return /\.(mp4|webm|mov|avi|mkv|m4v)$/i.test(fileName)
    ? ["视频", Film, "amber"] as const : ["音频", Music, "blue"] as const;
  return ["文档", FileText, "blue"] as const;
}

export function MessageWorkCard({ workRef, work, publisherName, onOpenWork }: MessageWorkCardProps) {
  const [format, Icon, tone] = workFormat(workRef);
  const title = work?.title || workRef.title || workRef.fileName;
  const detail = workRef.note || publisherName || (workRef.fileName !== title ? workRef.fileName : "");
  return (
    <button
      type="button"
      className="msg-work-card"
      title={`打开「${title}」 v${workRef.version}${detail ? " · " + detail : ""}`}
      onClick={() => onOpenWork(workRef.workId, workRef.version, workRef)}
    >
      <span className="msg-work-icon" style={{ color: `var(--${tone})` }}>
        <Icon size={19} strokeWidth={1.8} aria-hidden />
      </span>
      <span className="msg-work-info">
        <span className="msg-work-title">{title}</span>
        <span className="msg-work-meta">
          {format} · v{workRef.version}{detail && <span> · {detail}</span>}
        </span>
      </span>
      <ArrowUpRight size={15} aria-hidden />
    </button>
  );
}
