import type { AppUpdateViewState } from "./appUpdate.ts";

export type TitlebarUpdateTone = "update" | "busy" | "ready" | "reload" | "error";
export interface TitlebarUpdateView {
  tone: TitlebarUpdateTone;
  label: string;
  short: string;
  hint: string;
  apply: boolean;
}

const tag = (raw?: string) => {
  const v = (raw || "").trim();
  return v ? (/^[vV]/.test(v) ? v : `v${v}`) : "";
};
const flat = (raw?: string) => (raw || "").replace(/\s+/g, " ").trim();

const BUSY: Record<string, [string, string]> = {
  downloading: ["下载中…", "正在下载更新"],
  installing: ["安装中…", "正在安装更新"],
  restarting: ["重启中…", "正在重启切换版本"],
};

/** Pure projection of the shared app-update store onto the titlebar capsule. */
export function projectTitlebarUpdate(update: AppUpdateViewState): TitlebarUpdateView | null {
  const { status } = update;
  const latest = tag(status.latestVersion);
  if (update.reloadNeeded) {
    const target = tag(update.reloadVersion);
    return {
      tone: "reload", label: target ? `刷新至 ${target}` : "刷新页面", short: "刷新", apply: true,
      hint: target ? `服务已更新至 ${target}，点击刷新加载新版本` : "服务已更新，点击刷新加载新版本",
    };
  }
  const busy = BUSY[status.state];
  if (busy) {
    return {
      tone: "busy", label: busy[0], short: busy[0], apply: false,
      hint: `${busy[1]}${latest ? ` ${latest}` : ""}，点击查看进度`,
    };
  }
  if (status.state === "waiting_idle") {
    return {
      tone: "ready", label: "新版本就绪", short: "就绪", apply: false,
      hint: `${latest ? `新版本 ${latest} ` : "新版本"}已就绪，点击查看正在干活的话题，按需重启`,
    };
  }
  const actionError = flat(update.actionError);
  if (status.available && (status.state === "error" || actionError)) {
    const reason = actionError || flat(status.error);
    return {
      tone: "error", label: "更新失败", short: "失败", apply: false,
      hint: reason ? `更新失败：${reason}，点击查看原因并重试` : "更新失败，点击查看原因并重试",
    };
  }
  if (update.autoCheck === false || !status.available) return null;
  const current = tag(status.currentVersion);
  const canApply = status.canSelfUpdate === true;
  const pair = current && latest ? `当前版本 ${current} → ${latest}` : latest ? `新版本 ${latest}` : current ? `当前版本 ${current}` : "发现可用更新";
  return {
    tone: "update", label: latest ? `更新 ${latest}` : "更新", short: "更新", apply: canApply,
    hint: `${pair}，点击${canApply ? "一键下载安装" : "查看更新详情"}`,
  };
}

/** Pure visibility rule for the corner app-update pill. */
export function shouldShowAppCornerPill(update: AppUpdateViewState, hideAppCornerPill = false): boolean {
  if (hideAppCornerPill) return false;
  const { status, reloadNeeded, autoCheck, dismissed } = update;
  const busy =
    status.state === "downloading" ||
    status.state === "installing" ||
    status.state === "restarting";
  return (
    reloadNeeded ||
    busy ||
    status.state === "waiting_idle" ||
    Boolean(autoCheck && status.available && !dismissed)
  );
}
