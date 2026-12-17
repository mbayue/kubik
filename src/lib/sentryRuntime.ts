import {
  captureException,
  init,
  type Breadcrumb,
  type ErrorEvent,
} from "@sentry/react";

/** Initialize the tree-shaken Sentry browser client cleanly off the main entry bundle. */
export function initSentryClient(options: {
  dsn: string;
  environment: string;
  beforeSend: (event: ErrorEvent) => ErrorEvent | null;
  beforeBreadcrumb: (breadcrumb: Breadcrumb) => Breadcrumb | null;
}): void {
  init({
    dsn: options.dsn,
    environment: options.environment,
    tracesSampleRate: 0,
    beforeSend(event) {
      return options.beforeSend(event);
    },
    beforeBreadcrumb(breadcrumb) {
      return options.beforeBreadcrumb(breadcrumb);
    },
  });
}

/** Capture an exception using the initialized Sentry browser client. */
export function captureSentryClientException(
  error: unknown,
  extra?: Record<string, unknown>,
): void {
  captureException(error, extra ? { extra } : undefined);
}
