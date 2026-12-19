import { AlertCircle, X } from "lucide-react";
import { useEffect, useState } from "react";
import { onExternalLinkFailure, type ExternalLinkFailure } from "../lib/openRouter";
import "./ExternalLinkToast.css";

const AUTO_DISMISS_MS = 6500;

interface ToastCopy {
  title: string;
  detail: string;
}

function formatFailureCopy(failure: ExternalLinkFailure): ToastCopy {
  if (failure.code === "browser_profile_in_use") {
    return {
      title: "未能唤起默认浏览器",
      detail: "可能与浏览器权限不一致或配置被占用，可从桌面重启猫咖",
    };
  }
  return {
    title: "无法打开链接",
    detail: "请检查系统默认浏览器设置后重试",
  };
}

export function ExternalLinkToast() {
  const [failure, setFailure] = useState<ExternalLinkFailure | null>(null);
  const [paused, setPaused] = useState(false);

  useEffect(
    () =>
      onExternalLinkFailure((next) => {
        setPaused(false);
        setFailure(next);
      }),
    [],
  );

  useEffect(() => {
    if (!failure || paused) return;
    const timer = window.setTimeout(() => setFailure(null), AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [failure, paused]);

  useEffect(() => {
    if (!failure) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setFailure(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [failure]);

  if (!failure) return null;

  const { title, detail } = formatFailureCopy(failure);

  return (
    <div
      className="ext-link-toast"
      role="alert"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <span className="ext-link-toast__icon" aria-hidden="true">
        <AlertCircle size={15} strokeWidth={2} />
      </span>
      <div className="ext-link-toast__body">
        <div className="ext-link-toast__title">{title}</div>
        <div className="ext-link-toast__detail">{detail}</div>
      </div>
      <button
        type="button"
        className="ext-link-toast__close"
        aria-label="关闭提示"
        onClick={() => setFailure(null)}
      >
        <X size={14} strokeWidth={2} />
      </button>
    </div>
  );
}
