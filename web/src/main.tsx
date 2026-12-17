import { startSession } from "./lib/session";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/noto-sans-mono";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/primitives.css";
import "./styles/layout.css";
import { App } from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import "./styles/markdown.css";
import "./styles/works.css";
import { installGlobalErrorHandlers } from "./lib/clientError";
import { readCachedUIStyle } from "./lib/uiStyle";

document.documentElement.dataset.uiStyle = readCachedUIStyle();
installGlobalErrorHandlers();

void startSession().then(() => createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
));
