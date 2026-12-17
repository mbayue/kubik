import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import { AppErrorBoundary } from "@/components/AsyncStates";
import { initFrontendSentry, isFrontendSentryEnabled } from "@/lib/sentry";
import "./index.css";
import App from "./App.tsx";

const convex = new ConvexReactClient(import.meta.env.VITE_CONVEX_URL as string);
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AppErrorBoundary>
      <ConvexProvider client={convex}>
        <App />
      </ConvexProvider>
    </AppErrorBoundary>
  </StrictMode>,
);

if (isFrontendSentryEnabled()) {
  const scheduleSentryInit = () => {
    void initFrontendSentry();
  };
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(scheduleSentryInit, { timeout: 2000 });
  } else {
    window.setTimeout(scheduleSentryInit, 0);
  }
}
