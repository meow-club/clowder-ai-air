import { AlertCircle, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useI18n } from "../lib/i18n";
import { onExternalLinkFailure, type ExternalLinkFailure } from "../lib/openRouter";
import "./ExternalLinkToast.css";

const AUTO_DISMISS_MS = 6500;

interface ToastCopy {
  title: string;
  detail: string;
}

function formatFailureCopy(
  failure: ExternalLinkFailure,
  L: (zh: string, en: string) => string,
): ToastCopy {
  if (failure.code === "browser_profile_in_use") {
    return {
      title: L("未能唤起默认浏览器", "Couldn't open default browser"),
      detail: L(
        "可能与浏览器权限不一致或配置被占用，可从桌面重启猫咖",
        "Browser permissions or profile lock may be blocking launch. Try restarting Clowder from the desktop.",
      ),
    };
  }
  return {
    title: L("无法打开链接", "Unable to open link"),
    detail: L("请检查系统默认浏览器设置后重试", "Check your default browser settings and try again."),
  };
}

export function ExternalLinkToast() {
  const { L } = useI18n();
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

  const { title, detail } = formatFailureCopy(failure, L);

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
        aria-label={L("关闭提示", "Dismiss notice")}
        onClick={() => setFailure(null)}
      >
        <X size={14} strokeWidth={2} />
      </button>
    </div>
  );
}
