export interface SentryErrorFallbackProps {
  onReset: () => void;
}

/** Recovery screen rendered on unexpected UI crashes. */
export function SentryErrorFallback({ onReset }: SentryErrorFallbackProps) {
  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="flex min-h-dvh items-center justify-center bg-background px-4 py-12 text-foreground"
    >
      <div className="core-wrap max-w-xl">
        <section
          role="alert"
          aria-labelledby="sentry-fallback-title"
          className="core-panel"
        >
          <div className="core-panel-head">
            <span className="core-panel-title">Runtime error boundary</span>
            <span className="text-[13px] text-[var(--core-mute)]">
              Kubik UI
            </span>
          </div>

          <div className="flex flex-col gap-4 px-5 pb-6">
            <h1 id="sentry-fallback-title" className="core-workspace-h1">
              Something went wrong
            </h1>
            <p className="text-[15px] leading-relaxed text-[var(--core-mute)]">
              An unexpected UI error interrupted this view. Your BYOK keys stay
              in this tab and are removed from error reports.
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
    </main>
  );
}
