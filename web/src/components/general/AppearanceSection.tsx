import { AlertCircle, Cat, Check, Monitor, Moon, Sun, Terminal, WifiOff, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { LocalePref, UIStyle } from "../../lib/api";
import {
  getBackendConnectionState,
  retryBackendConnection,
  subscribeBackendConnection,
} from "../../lib/backendConnection";
import { defaultFonts, fontMax, fontMin, getFonts, setFonts, subscribeFonts } from "../../lib/fontPrefs";
import { useI18n } from "../../lib/i18n";
import type { NewTopicButtonPosition } from "../../lib/newTopicPrefs";
import type { ThemePref } from "../SettingsModal";
import { RefreshSpinner } from "../WorkingIndicator";

export interface AppearanceSectionProps {
  themePref: ThemePref;
  uiStyle: UIStyle;
  newTopicButtonPosition: NewTopicButtonPosition;
  switchingStyle: boolean;
  uiStyleError: {
    message: string;
    retryStyle?: UIStyle;
    retryLocale?: LocalePref;
  } | null;
  onChangeTheme: (pref: ThemePref) => void;
  onSelectUIStyle: (style: UIStyle) => Promise<void> | void;
  onSelectLocale: (locale: LocalePref) => Promise<void> | void;
  onChangeNewTopicButtonPosition: (pos: NewTopicButtonPosition) => void;
  onDismissUIStyleError: () => void;
}

export function AppearanceSection({
  themePref,
  uiStyle,
  newTopicButtonPosition,
  switchingStyle,
  uiStyleError,
  onChangeTheme,
  onSelectUIStyle,
  onSelectLocale,
  onChangeNewTopicButtonPosition,
  onDismissUIStyleError,
}: AppearanceSectionProps) {
  const { t, L } = useI18n();
  const fonts = useSyncExternalStore(subscribeFonts, getFonts, getFonts);
  const fontsChanged = fonts.ui !== defaultFonts.ui || fonts.content !== defaultFonts.content;

  const backendConn = useSyncExternalStore(
    subscribeBackendConnection,
    getBackendConnectionState,
    getBackendConnectionState,
  );
  const recoveredSeqRef = useRef(backendConn.recoveredSeq);
  recoveredSeqRef.current = backendConn.recoveredSeq;

  const [errAtRecoveredSeq, setErrAtRecoveredSeq] = useState<number | null>(null);
  useEffect(() => {
    setErrAtRecoveredSeq(uiStyleError ? recoveredSeqRef.current : null);
  }, [uiStyleError]);

  const reconnectedSinceErr =
    Boolean(uiStyleError) &&
    backendConn.status === "connected" &&
    errAtRecoveredSeq !== null &&
    backendConn.recoveredSeq > errAtRecoveredSeq;

  const isNewTopicBottom = newTopicButtonPosition === "bottom";
  const renderThumbSidebar = () => (
    <div className={`general-thumb-sb${isNewTopicBottom ? " is-btn-bottom" : ""}`}>
      {isNewTopicBottom ? (
        <>
          <div className="general-thumb-sb-lines">
            <span className="general-thumb-dot" />
            <span className="general-thumb-dot" />
          </div>
          <span className="general-thumb-dot is-on" />
        </>
      ) : (
        <div className="general-thumb-sb-lines">
          <span className="general-thumb-dot is-on" />
          <span className="general-thumb-dot" />
          <span className="general-thumb-dot" />
        </div>
      )}
    </div>
  );

  return (
    <>
      <div className="general-sec-head">
        <span className="general-sec-title-wrap">
          <span>{L("外观与显示", "Appearance & Display")}</span>
          {backendConn.status !== "connected" && (
            <span
              className={`general-conn-chip${backendConn.status === "disconnected" ? " is-offline" : ""}`}
              role="status"
              aria-live="polite"
            >
              <WifiOff size={11} aria-hidden="true" />
              <span>
                {backendConn.status === "reconnecting"
                  ? t("general.appearance.connReconnecting")
                  : t("general.appearance.connLost")}
              </span>
              {backendConn.status === "disconnected" && (
                <button
                  type="button"
                  className="general-conn-retry"
                  disabled={backendConn.checking}
                  onClick={() => void retryBackendConnection()}
                >
                  {t("general.appearance.connRetry")}
                </button>
              )}
            </span>
          )}
        </span>
        <span className="general-sec-right">
          {fontsChanged && (
            <button type="button" className="general-reset-link" onClick={() => setFonts(defaultFonts)}>
              {L("恢复默认字号", "Reset font sizes")}
            </button>
          )}
          <span className="general-sec-meta">{L("仅当前设备生效", "This device only")}</span>
        </span>
      </div>

      <div className="general-look-grid">
        <button
          type="button"
          className={`general-style-card${uiStyle === "catcafe" ? " is-active" : ""}`}
          aria-pressed={uiStyle === "catcafe"}
          disabled={switchingStyle}
          title={t("general.style.catcafe.title")}
          onClick={() => void onSelectUIStyle("catcafe")}
        >
          <div className="general-thumb general-thumb-cat" aria-hidden="true">
            {renderThumbSidebar()}
            <div className="general-thumb-main">
              <div className="general-thumb-msg">
                <span className="general-thumb-av is-cat">
                  <Cat size={9} strokeWidth={2.3} />
                </span>
                <span className="general-thumb-line" />
              </div>
              <span className="general-thumb-line is-short" />
            </div>
          </div>
          <div className="general-style-foot">
            <div className="general-style-copy">
              <span className="general-style-name">{t("general.style.catcafe.name")}</span>
              <span className="general-style-sub">{t("general.style.catcafe.sub")}</span>
            </div>
            <span className="general-check-mark" aria-hidden="true">
              <Check size={10} strokeWidth={3} />
            </span>
          </div>
        </button>

        <button
          type="button"
          className={`general-style-card${uiStyle === "minimal" ? " is-active" : ""}`}
          aria-pressed={uiStyle === "minimal"}
          disabled={switchingStyle}
          title={t("general.style.minimal.title")}
          onClick={() => void onSelectUIStyle("minimal")}
        >
          <div className="general-thumb general-thumb-min" aria-hidden="true">
            {renderThumbSidebar()}
            <div className="general-thumb-main">
              <div className="general-thumb-msg">
                <span className="general-thumb-av is-min">
                  <Terminal size={9} strokeWidth={2.3} />
                </span>
                <span className="general-thumb-line" />
              </div>
              <span className="general-thumb-line is-short" />
            </div>
          </div>
          <div className="general-style-foot">
            <div className="general-style-copy">
              <span className="general-style-name">{t("general.style.minimal.name")}</span>
              <span className="general-style-sub">{t("general.style.minimal.sub")}</span>
            </div>
            <span className="general-check-mark" aria-hidden="true">
              <Check size={10} strokeWidth={3} />
            </span>
          </div>
        </button>

        <div className="general-theme-col" role="group" aria-label={t("general.theme.groupLabel")}>
          <div className="general-theme-label">{t("general.theme.label")}</div>
          <div className="general-theme-opts">
            <button
              type="button"
              className={`general-theme-opt${themePref === "light" ? " is-active" : ""}`}
              aria-pressed={themePref === "light"}
              onClick={() => onChangeTheme("light")}
            >
              <Sun size={13} />
              <span>{t("general.theme.light")}</span>
            </button>
            <button
              type="button"
              className={`general-theme-opt${themePref === "dark" ? " is-active" : ""}`}
              aria-pressed={themePref === "dark"}
              onClick={() => onChangeTheme("dark")}
            >
              <Moon size={13} />
              <span>{t("general.theme.dark")}</span>
            </button>
            <button
              type="button"
              className={`general-theme-opt${themePref === "system" ? " is-active" : ""}`}
              aria-pressed={themePref === "system"}
              onClick={() => onChangeTheme("system")}
            >
              <Monitor size={13} />
              <span>{t("general.theme.system")}</span>
            </button>
          </div>
        </div>
      </div>

      {uiStyleError && (
        <div className="general-style-feedback" role="alert" aria-live="assertive">
          <AlertCircle size={13} aria-hidden="true" className="general-style-feedback-icon" />
          <span className="general-style-feedback-text">
            {uiStyleError.message}
            {reconnectedSinceErr ? t("general.style.reconnectedHint") : ""}
          </span>
          <div className="general-style-feedback-actions">
            {(uiStyleError.retryStyle || uiStyleError.retryLocale) && (
              <button
                type="button"
                className="general-style-feedback-btn"
                disabled={switchingStyle}
                onClick={() => {
                  if (uiStyleError.retryLocale) {
                    void onSelectLocale(uiStyleError.retryLocale);
                  } else if (uiStyleError.retryStyle) {
                    void onSelectUIStyle(uiStyleError.retryStyle);
                  }
                }}
              >
                <RefreshSpinner active={switchingStyle} size={11} />
                <span>{switchingStyle ? t("general.style.switching") : t("general.style.retry")}</span>
              </button>
            )}
            <button
              type="button"
              className="general-style-feedback-close"
              aria-label={t("general.style.dismissError")}
              onClick={onDismissUIStyleError}
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      <div className="inset-group">
        <FontSettingsGroup fonts={fonts} />

        <div className="inset-div" />

        <div className="general-inset-row">
          <div
            className="general-row-copy"
            title={L(
              "选择左侧栏「新话题」按钮的摆放位置，仅当前设备生效",
              "Choose where the New Topic button sits in the sidebar (this device only)",
            )}
          >
            <div className="general-row-inline">
              <span className="general-row-title">{L("「新话题」按钮位置", "“New Topic” button position")}</span>
              <span className="general-row-hint">
                {newTopicButtonPosition === "top"
                  ? L("左上角对齐主流工具", "Top-left like standard apps")
                  : L("左下角贴近输入区", "Bottom-left near the composer")}
              </span>
            </div>
          </div>
          <div className="general-row-ctrl">
            <div className="seg" role="group" aria-label={L("新话题按钮位置", "New Topic button position")}>
              <button
                type="button"
                className={`seg-btn${newTopicButtonPosition === "top" ? " is-active" : ""}`}
                aria-pressed={newTopicButtonPosition === "top"}
                onClick={() => onChangeNewTopicButtonPosition("top")}
              >
                <span>{L("左上角", "Top-left")}</span>
              </button>
              <button
                type="button"
                className={`seg-btn${newTopicButtonPosition === "bottom" ? " is-active" : ""}`}
                aria-pressed={newTopicButtonPosition === "bottom"}
                onClick={() => onChangeNewTopicButtonPosition("bottom")}
              >
                <span>{L("左下角", "Bottom-left")}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

function FontSettingsGroup({ fonts }: { fonts: typeof defaultFonts }) {
  const { L } = useI18n();
  const rows: Array<{
    field: "ui" | "content";
    title: string;
    hint: string;
    min: number;
    max: number;
    defaultVal: number;
  }> = [
    {
      field: "ui",
      title: L("界面字号", "Interface size"),
      hint: L("侧栏、菜单与按钮", "Sidebar, menus & controls"),
      min: fontMin,
      max: fontMax.ui,
      defaultVal: defaultFonts.ui,
    },
    {
      field: "content",
      title: L("内容字号", "Content size"),
      hint: L("消息正文与代码块", "Message body & code"),
      min: fontMin,
      max: fontMax.content,
      defaultVal: defaultFonts.content,
    },
  ];

  const stepFont = (field: "ui" | "content", delta: number, min: number, max: number) => {
    const next = Math.max(min, Math.min(max, fonts[field] + delta));
    if (next !== fonts[field]) {
      setFonts({ ...fonts, [field]: next });
    }
  };

  return (
    <>
      {rows.map((row, idx) => {
        const value = fonts[row.field];
        const pct = ((value - row.min) / (row.max - row.min)) * 100;
        const ticks: number[] = [];
        for (let v = row.min; v <= row.max; v += 1) ticks.push(v);
        return (
          <div key={row.field}>
            {idx > 0 && <div className="inset-div" />}
            <div className="general-inset-row font-slider-row">
              <div className="general-row-copy">
                <div className="general-row-inline">
                  <span className="general-row-title">{row.title}</span>
                  <span className="general-row-hint">{row.hint}</span>
                </div>
              </div>
              <div className="font-slider-ctrl">
                <button
                  type="button"
                  className="font-glyph is-sm"
                  disabled={value <= row.min}
                  aria-label={L(`减小${row.title}`, `Decrease ${row.title}`)}
                  title={L("减小 1px", "Decrease 1px")}
                  onClick={() => stepFont(row.field, -1, row.min, row.max)}
                >
                  A
                </button>
                <div className="font-step-track">
                  <div className="font-step-bg" />
                  <div className="font-step-fill" style={{ width: `${pct}%` }} />
                  <div className="font-step-ticks" aria-hidden="true">
                    {ticks.map((v) => (
                      <span
                        key={v}
                        className={`font-step-tick${v === row.defaultVal ? " is-default" : ""}`}
                      />
                    ))}
                  </div>
                  <input
                    type="range"
                    className="font-step-range"
                    min={row.min}
                    max={row.max}
                    step={1}
                    value={value}
                    aria-label={row.title}
                    aria-valuetext={`${value} px`}
                    onChange={(e) => setFonts({ ...fonts, [row.field]: Number(e.target.value) })}
                  />
                </div>
                <button
                  type="button"
                  className="font-glyph is-lg"
                  disabled={value >= row.max}
                  aria-label={L(`增大${row.title}`, `Increase ${row.title}`)}
                  title={L("增大 1px", "Increase 1px")}
                  onClick={() => stepFont(row.field, 1, row.min, row.max)}
                >
                  A
                </button>
                <span className="font-val-pill">{value} px</span>
              </div>
            </div>
          </div>
        );
      })}
    </>
  );
}
