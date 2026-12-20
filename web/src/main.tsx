import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/noto-sans-mono";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/primitives.css";
import "./styles/layout.css";
import { App } from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { MobileRelayApp } from "./components/MobileRelayApp";
import "./styles/markdown.css";
import "./styles/hljs.css";
import "./styles/works.css";
import "./styles/staticStatus.css";
import { installGlobalErrorHandlers } from "./lib/clientError";
import { readCachedLocale, syncDocumentLang } from "./lib/i18n";
import { relayClient } from "./lib/relayClient";
import { initFonts } from "./lib/fontPrefs";
import { readCachedUIStyle } from "./lib/uiStyle";

initFonts();
document.documentElement.dataset.uiStyle = readCachedUIStyle();
syncDocumentLang(readCachedLocale("local").resolvedLocale);
installGlobalErrorHandlers();
if (
  import.meta.env.DEV ||
  window.location.search.includes("layout-audit") ||
  window.location.search.includes("stress=long")
) {
  void import("./lib/layoutAudit").then((m) => m.initLayoutAudit());
}

function RootEntry() {
  const [boot, setBoot] = useState<{
    ready: boolean;
    remoteMode: boolean;
    pairError?: string;
  }>({ ready: false, remoteMode: false });

  useEffect(() => {
    let active = true;
    void relayClient
      .bootstrap()
      .then((res) => {
        if (active) setBoot({ ready: true, remoteMode: res.remoteMode, pairError: res.pairError });
      })
      .catch(() => {
        if (active) setBoot({ ready: true, remoteMode: false });
      });
    return () => {
      active = false;
    };
  }, []);

  if (!boot.ready) {
    return null;
  }
  if (boot.remoteMode) {
    return <MobileRelayApp initialPairError={boot.pairError} />;
  }
  return <App />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <RootEntry />
    </ErrorBoundary>
  </StrictMode>,
);
