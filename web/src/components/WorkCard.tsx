import { FileText, Film, Globe, Music } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { workVersionRawUrl, type Agent, type Work } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { RelayImage, useRelayMediaUrl } from "./RelayImage";
import { formatRelativeWorkTime, formatWorkSize } from "./WorkPreviewSurface";

const AUDIO_WAVE_HEIGHTS = [16, 30, 42, 22, 38, 28, 18, 36, 44, 26, 20, 34, 24, 14];

/** Lazy scaled static preview for HTML works — mounts iframe only when scrolled into view. */
function LazyHtmlThumb({ src, title }: { src: string; title: string }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const { resolvedUrl } = useRelayMediaUrl(visible ? src : "");
  const effectiveSrc = resolvedUrl || src;

  useEffect(() => {
    const el = hostRef.current;
    if (!el || visible) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          obs.disconnect();
        }
      },
      { rootMargin: "120px" },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [visible]);

  return (
    <div ref={hostRef} style={{ width: "100%", height: "100%", position: "relative" }}>
      {visible && effectiveSrc ? (
        <iframe
          src={effectiveSrc}
          title={title}
          className="work-html-thumb-frame"
          sandbox="allow-scripts"
          loading="lazy"
          tabIndex={-1}
        />
      ) : (
        <div className="work-media-thumb">
          <Globe size={20} />
        </div>
      )}
    </div>
  );
}

/** Thumbnail renderer shared by the Works Library and Recent Works section. */
export function WorkCardThumbnail({ work }: { work: Work }) {
  const { L } = useI18n();
  const latest = work.latest;
  const rawUrl = latest ? workVersionRawUrl(work.id, latest.version) : "";

  if (work.kind === "image" && rawUrl) {
    return <RelayImage src={rawUrl} alt={work.title} loading="lazy" />;
  }

  if (work.kind === "html" && rawUrl) {
    return <LazyHtmlThumb src={rawUrl} title={work.title} />;
  }

  if (work.kind === "doc") {
    const isPdf =
      latest?.fileName.toLowerCase().endsWith(".pdf") ||
      latest?.mimeType.toLowerCase().includes("pdf");
    return (
      <div className="work-doc-thumb">
        <div className="work-doc-thumb-head">
          <FileText size={13} style={{ color: "var(--amber)", flexShrink: 0 }} />
          <span>{latest?.fileName || work.title}</span>
        </div>
        {latest?.excerpt ? (
          <div className="work-doc-thumb-excerpt">{latest.excerpt}</div>
        ) : (
          <div className="work-doc-thumb-excerpt" style={{ color: "var(--ink-3)" }}>
            {isPdf
              ? L(`PDF 文档 · ${formatWorkSize(latest?.sizeBytes ?? 0)}`, `PDF · ${formatWorkSize(latest?.sizeBytes ?? 0)}`)
              : formatWorkSize(latest?.sizeBytes ?? 0)}
          </div>
        )}
      </div>
    );
  }

  const isVideo = latest?.mimeType.startsWith("video/");
  return (
    <div className="work-media-thumb">
      {isVideo ? (
        <>
          <Film size={22} />
          <span style={{ fontSize: "0.82143rem", color: "var(--ink-3)" }}>
            {latest?.fileName || L("视频作品", "Video")}
          </span>
        </>
      ) : (
        <>
          <div className="work-media-waves" aria-hidden="true">
            {AUDIO_WAVE_HEIGHTS.map((h, i) => (
              <span
                key={i}
                className={i < 5 ? "is-accent" : ""}
                style={{ height: `${h}px` }}
              />
            ))}
          </div>
          <span
            style={{
              fontSize: "0.82143rem",
              color: "var(--ink-3)",
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
            }}
          >
            <Music size={12} />
            {formatWorkSize(latest?.sizeBytes ?? 0)}
          </span>
        </>
      )}
    </div>
  );
}

interface WorkCardProps {
  work: Work;
  agent?: Agent;
  onClick: () => void;
}

/** Borderless surface preview card for a published work. */
export function WorkCard({ work, agent, onClick }: WorkCardProps) {
  const { resolvedLocale } = useI18n();
  return (
    <button type="button" className="work-card" onClick={onClick}>
      <div className="work-card-thumb">
        <WorkCardThumbnail work={work} />
      </div>
      <div className="work-card-meta">
        <div className="work-card-title-row">
          <span className="work-card-title">{work.title}</span>
          {work.latestVersion > 1 && <span className="work-ver-pill">v{work.latestVersion}</span>}
        </div>
        <div className="work-card-sub">
          <div className="work-card-origin">
            <AgentAvatar agent={agent} size={AVATAR_SIZE.compact} />
            <span className="work-card-topic">
              {work.topicTitle || work.projectName || work.slug}
            </span>
          </div>
          <span style={{ flexShrink: 0 }}>
            {formatRelativeWorkTime(work.updatedAt, resolvedLocale)}
          </span>
        </div>
      </div>
    </button>
  );
}
