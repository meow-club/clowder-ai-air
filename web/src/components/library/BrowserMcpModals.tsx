import { Check, Copy, ExternalLink, FolderOpen, X } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import { api, type BrowserOpenResult, type BrowserStatus } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { detectClientBrowserHint, isMacPlatform, tildePath, type LibraryNotice } from "./helpers";

export interface BrowserUninstallState {
  removeFolder: boolean;
  openChrome: boolean;
}

interface BrowserMcpModalsProps {
  browserGuideOpen: boolean;
  setBrowserGuideOpen: Dispatch<SetStateAction<boolean>>;
  browserStatus: BrowserStatus | null;
  setBrowserStatus: Dispatch<SetStateAction<BrowserStatus | null>>;
  browserOpenResult: BrowserOpenResult | null;
  setBrowserOpenResult: Dispatch<SetStateAction<BrowserOpenResult | null>>;
  selectedBrowserId: string;
  setSelectedBrowserId: Dispatch<SetStateAction<string>>;
  guideCopiedKey: "url" | "dir" | null;
  copyGuideText: (text: string, key: "url" | "dir") => Promise<void>;
  browserUninstallModal: BrowserUninstallState | null;
  setBrowserUninstallModal: Dispatch<SetStateAction<BrowserUninstallState | null>>;
  handleConfirmUninstallBrowser: () => Promise<void>;
  setNotice: (notice: LibraryNotice | null) => void;
  busy: boolean;
}

export function BrowserMcpModals({
  browserGuideOpen,
  setBrowserGuideOpen,
  browserStatus,
  setBrowserStatus,
  browserOpenResult,
  setBrowserOpenResult,
  selectedBrowserId,
  setSelectedBrowserId,
  guideCopiedKey,
  copyGuideText,
  browserUninstallModal,
  setBrowserUninstallModal,
  handleConfirmUninstallBrowser,
  setNotice,
  busy,
}: BrowserMcpModalsProps) {
  const { L } = useI18n();
  return (
    <>
  {/* Clowder Browser Guided Install Modal */}
  {browserGuideOpen &&
    (() => {
      const isMac = isMacPlatform();
      const fileMgrName = isMac ? L("访达", "Finder") : L("文件夹", "Folder");
      const shortcutOpenUrl = isMac ? L("⌘L → ⌘V → 回车", "⌘L → ⌘V → Enter") : L("Ctrl+L → Ctrl+V → 回车", "Ctrl+L → Ctrl+V → Enter");
      const detected = browserStatus?.detectedBrowsers ?? [];
      const activeBrowser =
        detected.find((b) => b.id === selectedBrowserId) ?? detected[0] ?? null;
      const targetId = activeBrowser?.id || browserOpenResult?.browserId || "";
      const targetName = activeBrowser?.name || browserOpenResult?.browserName || L("浏览器", "Browser");
      const targetUrl =
        activeBrowser?.extensionsUrl ||
        browserOpenResult?.extensionsUrl ||
        "chrome://extensions";
      const matchedOpenRes =
        browserOpenResult &&
        (!targetId || !browserOpenResult.browserId || browserOpenResult.browserId === targetId)
          ? browserOpenResult
          : null;
      const openedDirectly = Boolean(matchedOpenRes?.openedExtensionsPage);
      const copiedAutomatically = Boolean(matchedOpenRes?.copiedUrl);

      const openTargetBrowserAndFolder = async () => {
        try {
          await navigator.clipboard.writeText(targetUrl);
        } catch {
          // Backend also copies via pbcopy / clip when needed
        }
        try {
          const res = await api.openBrowserChrome({
            revealFolder: true,
            activateOnFallback: true,
            browserId: targetId || undefined,
            browserHint: detectClientBrowserHint(),
          });
          setBrowserStatus(res.status);
          setBrowserOpenResult(res.openResult ?? null);
        } catch (e) {
          setNotice({
            kind: "err",
            text: e instanceof Error ? e.message : String(e),
          });
        }
      };

      const revealFolderOnly = async () => {
        try {
          const res = await api.openBrowserChrome({
            openBrowser: false,
            revealFolder: true,
          });
          setBrowserStatus(res.status);
        } catch (e) {
          setNotice({
            kind: "err",
            text: e instanceof Error ? e.message : String(e),
          });
        }
      };

      return (
        <div className="lib-modal-scrim" onClick={() => setBrowserGuideOpen(false)}>
          <div
            className="lib-modal"
            style={{ width: "min(520px, 100%)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="lib-modal-head">
              <span className="lib-modal-title">{L("安装 Clowder Browser 扩展", "Install Clowder Browser Extension")}</span>
              <button
                type="button"
                className="lib-icon-btn"
                onClick={() => setBrowserGuideOpen(false)}
              >
                <X size={15} />
              </button>
            </div>
            <div className="lib-modal-body lib-guide-steps">
              {detected.length > 0 && (
                <div className="lib-guide-browsers">
                  <span className="lib-guide-browsers-label">{L("目标浏览器", "Target browser")}</span>
                  <div className="lib-guide-browsers-list">
                    {detected.map((b) => {
                      const isSelected = activeBrowser?.id === b.id;
                      return (
                        <button
                          key={b.id}
                          type="button"
                          className={`lib-guide-browser-btn${isSelected ? " is-active" : ""}`}
                          onClick={() => {
                            setSelectedBrowserId(b.id);
                            if (browserOpenResult?.browserId !== b.id) {
                              setBrowserOpenResult(null);
                            }
                          }}
                        >
                          {b.running && <span className="lib-guide-running-dot" />}
                          <span>{b.name}</span>
                          {b.running && <span className="lib-guide-browser-meta">{L("运行中", "Running")}</span>}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="lib-guide-step is-done">
                <span className="lib-step-badge is-done">
                  <Check size={12} />
                </span>
                <div className="lib-guide-step-body">
                  <div className="lib-guide-step-title">{L("已释放扩展并写入各 Agent 的 MCP 配置", "Extension extracted and MCP config synced to agents")}</div>
                  <div className="lib-guide-inline-row">
                    <span className="lib-aside">
                      {L("目录：", "Directory: ")}
                      <span className="lib-mono">{tildePath(browserStatus?.extensionDir)}</span>
                    </span>
                    {browserStatus?.extensionDir && (
                      <button
                        type="button"
                        className="lib-guide-copy-link"
                        onClick={() => void copyGuideText(browserStatus.extensionDir, "dir")}
                      >
                        {guideCopiedKey === "dir" ? (
                          <>
                            <Check size={11} />
                            <span>{L("已复制路径", "Path copied")}</span>
                          </>
                        ) : (
                          <>
                            <Copy size={11} />
                            <span>{L("复制路径", "Copy path")}</span>
                          </>
                        )}
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className={`lib-guide-step${browserStatus?.connected ? " is-done" : ""}`}>
                <span className={`lib-step-badge${browserStatus?.connected ? " is-done" : ""}`}>
                  {browserStatus?.connected ? <Check size={12} /> : "2"}
                </span>
                <div className="lib-guide-step-body">
                  <div className="lib-guide-step-title">
                    {openedDirectly
                      ? L(`在 ${targetName} 扩展页拖入文件夹`, `Drag the folder onto ${targetName}'s extensions page`)
                      : L(`在 ${targetName} 打开扩展页并拖入文件夹`, `Open ${targetName}'s extensions page and drag the folder in`)}
                  </div>
                  {openedDirectly ? (
                    <div className="lib-aside">
                      {L(
                        <>
                          已在 {targetName} 打开{" "}
                          <span className="lib-mono">{targetUrl}</span> 并弹出{fileMgrName}。
                          开启右上角「开发者模式」，将{" "}
                          <span className="lib-mono">Clowder Browser Extension</span>{" "}
                          文件夹直接拖进浏览器窗口即可。
                        </>,
                        <>
                          Opened <span className="lib-mono">{targetUrl}</span> in {targetName} and revealed {fileMgrName}.
                          Enable Developer Mode in the top right, then drag the{" "}
                          <span className="lib-mono">Clowder Browser Extension</span> folder into the browser window.
                        </>,
                      )}
                    </div>
                  ) : (
                    <>
                      <div className="lib-guide-url-bar">
                        <span className="lib-mono lib-guide-url-text">{targetUrl}</span>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void copyGuideText(targetUrl, "url")}
                        >
                          {guideCopiedKey === "url" || copiedAutomatically ? (
                            <>
                              <Check size={12} />
                              <span>{guideCopiedKey === "url" ? L("已复制", "Copied") : L("已自动复制", "Auto-copied")}</span>
                            </>
                          ) : (
                            <>
                              <Copy size={12} />
                              <span>{L("复制地址", "Copy URL")}</span>
                            </>
                          )}
                        </button>
                      </div>
                      <div className="lib-aside">
                        {L(
                          <>
                            点下方按钮打开文件夹并切到 {targetName}，地址栏粘贴回车（
                            <span className="lib-mono">{shortcutOpenUrl}</span>
                            ），开启右上角「开发者模式」，再把{" "}
                            <span className="lib-mono">Clowder Browser Extension</span>{" "}
                            文件夹拖进去即可。
                          </>,
                          <>
                            Click below to open the folder and switch to {targetName}. Paste in the address bar (
                            <span className="lib-mono">{shortcutOpenUrl}</span>
                            ), enable Developer Mode in the top right, then drag the{" "}
                            <span className="lib-mono">Clowder Browser Extension</span> folder into the page.
                          </>,
                        )}
                      </div>
                    </>
                  )}
                  <div className="lib-detail-acts" style={{ marginTop: 8 }}>
                    <button
                      type="button"
                      className={`btn btn-sm${openedDirectly ? "" : " primary"}`}
                      onClick={() => void openTargetBrowserAndFolder()}
                    >
                      <ExternalLink size={12} />
                      <span>
                        {openedDirectly
                          ? L(`再次打开 ${targetName} 与${fileMgrName}`, `Reopen ${targetName} & ${fileMgrName}`)
                          : L(`切到 ${targetName} 并打开${fileMgrName}`, `Switch to ${targetName} & open ${fileMgrName}`)}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="btn ghost btn-sm"
                      onClick={() => void revealFolderOnly()}
                    >
                      <FolderOpen size={12} />
                      <span>{L("仅打开文件夹", "Open folder only")}</span>
                    </button>
                  </div>
                </div>
              </div>

              <div className={`lib-guide-step${browserStatus?.connected ? " is-done" : ""}`}>
                <span className={`lib-step-badge${browserStatus?.connected ? " is-done" : ""}`}>
                  {browserStatus?.connected ? <Check size={12} /> : "3"}
                </span>
                <div className="lib-guide-step-body">
                  <div className="lib-guide-step-title">
                    {browserStatus?.connected
                      ? L(
                          `已连接 ${(browserStatus.browsers ?? []).map((b) => b.browser).join(" / ")}，可以开始使用了`,
                          `Connected to ${(browserStatus.browsers ?? []).map((b) => b.browser).join(" / ")} — ready to use`,
                        )
                      : L("正在自动检测浏览器扩展连接…", "Waiting for browser extension connection…")}
                  </div>
                  <div className="lib-aside">
                    {browserStatus?.connected
                      ? L("Agent 打开的页面会自动归入 Clowder 标签组并在空闲或退出时自动关闭。", "Tabs opened by agents stay in a Clowder tab group and close automatically when idle or done.")
                      : L("拖入完成后无需刷新，这里会自动亮绿灯。", "Once dropped in, this indicator turns green automatically.")}
                  </div>
                </div>
              </div>
            </div>
            <div className="lib-modal-foot">
              <button
                type="button"
                className={`btn btn-sm${browserStatus?.connected ? " primary" : ""}`}
                onClick={() => setBrowserGuideOpen(false)}
              >
                {browserStatus?.connected ? L("完成", "Done") : L("稍后再装", "Install later")}
              </button>
            </div>
          </div>
        </div>
      );
    })()}

  {/* Clowder Browser Uninstall Modal */}
  {browserUninstallModal && (
    <div className="lib-modal-scrim" onClick={() => setBrowserUninstallModal(null)}>
      <div
        className="lib-modal"
        style={{ width: "min(460px, 100%)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="lib-modal-head">
          <span className="lib-modal-title">{L("卸载 Clowder Browser", "Uninstall Clowder Browser")}</span>
          <button
            type="button"
            className="lib-icon-btn"
            onClick={() => setBrowserUninstallModal(null)}
          >
            <X size={15} />
          </button>
        </div>
        <div className="lib-modal-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="lib-summary-box">
            <div>{L("• 关闭所有由 Agent 打开的托管标签页", "• Close all managed tabs opened by agents")}</div>
            <div>{L("• 从资源库及所有本机 Agent 配置中安全撤回 clowder-browser", "• Safely remove clowder-browser from Library and all local agent configs")}</div>
          </div>
          <label className="lib-check-label">
            <input
              type="checkbox"
              checked={browserUninstallModal.removeFolder}
              onChange={(e) =>
                setBrowserUninstallModal((prev) =>
                  prev ? { ...prev, removeFolder: e.target.checked } : null,
                )
              }
            />
            <span>
              {L(
                <>同时删除本地扩展目录（<span className="lib-mono">{tildePath(browserStatus?.extensionDir)}</span>）</>,
                <>Also delete local extension folder (<span className="lib-mono">{tildePath(browserStatus?.extensionDir)}</span>)</>,
              )}
            </span>
          </label>
          <label className="lib-check-label">
            <input
              type="checkbox"
              checked={browserUninstallModal.openChrome}
              onChange={(e) =>
                setBrowserUninstallModal((prev) =>
                  prev ? { ...prev, openChrome: e.target.checked } : null,
                )
              }
            />
            <span>{L("在 Chrome 中定位该扩展详情页，方便点「移除」彻底清理", "Open the extension page in Chrome so you can click Remove")}</span>
          </label>
        </div>
        <div className="lib-modal-foot">
          <button
            type="button"
            className="btn ghost btn-sm"
            onClick={() => setBrowserUninstallModal(null)}
          >
            {L("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="btn danger-fill btn-sm"
            disabled={busy}
            onClick={() => void handleConfirmUninstallBrowser()}
          >
            {L("确认卸载", "Confirm uninstall")}
          </button>
        </div>
      </div>
    </div>
  )}
    </>
  );
}
