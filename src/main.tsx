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
    window.setTimeout(() => {
      const start = () => {
        void initFrontendSentry();
      };
      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(start, { timeout: 2000 });
      } else {
        start();
      }
    }, 3500);
  };

  if (document.readyState === "complete") {
    scheduleSentryInit();
  } else {
    window.addEventListener("load", scheduleSentryInit, { once: true });
  }
}
