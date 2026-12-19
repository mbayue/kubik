export interface SentryErrorFallbackProps {
  onReset: () => void;
}

/** Core Print-Lab error boundary recovery screen rendered on unexpected UI crashes. */
export function SentryErrorFallback({ onReset }: SentryErrorFallbackProps) {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-background px-4 py-12 text-foreground">
      <div className="core-wrap max-w-xl">
        <section
          role="alert"
          aria-labelledby="sentry-fallback-title"
          className="core-panel"
        >
          <div className="core-panel-head">
            <span className="core-panel-title">Runtime error boundary</span>
            <span className="font-mono text-[12px] text-[var(--core-mute)]">
              Kubik UI
            </span>
          </div>

          <div className="flex flex-col gap-4 p-6">
            <div className="core-kicker mb-0">Runtime recovery</div>
            <h1 id="sentry-fallback-title" className="core-workspace-h1">
              Something went wrong
            </h1>
            <p className="text-[15px] leading-relaxed text-[var(--core-mute)]">
              An unexpected UI error interrupted this view. Session BYOK
              credentials remain restricted to browser memory and are scrubbed
              before error telemetry leaves the browser.
            </p>

            <div className="flex flex-wrap items-center gap-3 pt-2">
              <button
                type="button"
                className="core-cta"
                onClick={() => {
                  window.location.reload();
                }}
              >
                Reload page
              </button>
              <button
                type="button"
                className="core-btn-secondary"
                onClick={onReset}
              >
                Try again
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
