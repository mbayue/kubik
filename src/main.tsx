import { StrictMode } from "react";
import * as Sentry from "@sentry/react";
import { createRoot } from "react-dom/client";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import { SentryErrorFallback } from "@/components/SentryErrorFallback";
import { initFrontendSentry } from "@/lib/sentry";
import "./index.css";
import App from "./App.tsx";

initFrontendSentry();

const convex = new ConvexReactClient(import.meta.env.VITE_CONVEX_URL as string);
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Sentry.ErrorBoundary
      fallback={({ resetError }) => (
        <SentryErrorFallback onReset={resetError} />
      )}
    >
      <ConvexProvider client={convex}>
        <App />
      </ConvexProvider>
    </Sentry.ErrorBoundary>
  </StrictMode>,
);
