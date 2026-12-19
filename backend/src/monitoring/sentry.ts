// Error monitoring with Sentry. Nothing is sent unless SENTRY_DSN is set, so a laptop, a test run and CI stay silent.
// The release name ties every event to the build that produced it and to the source maps uploaded for that build
// (npm run sentry:release), so a stack trace reads in the TypeScript source and not in dist/*.js.
import * as Sentry from "@sentry/node";

export interface MonitoringOptions {
  dsn?: string;
  release?: string;
  environment?: string;
  /** Tests pass a transport that keeps events in memory instead of sending them. */
  transport?: Sentry.NodeOptions["transport"];
}

let enabled = false;

/** Starts Sentry when a DSN is given. Returns whether it is on. Safe to call twice. */
export function initMonitoring(opts: MonitoringOptions = {}): boolean {
  const dsn = opts.dsn ?? process.env.SENTRY_DSN;
  if (!dsn) return false;
  Sentry.init({
    dsn,
    release: opts.release ?? process.env.SENTRY_RELEASE,
    environment: opts.environment ?? process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? "development",
    // Errors only: no tracing and no profiling. Personal data stays off at Sentry's default, which sends no cookies or
    // request bodies, because a workflow can carry a customer's data.
    tracesSampleRate: 0,
    ...(opts.transport ? { transport: opts.transport } : {}),
  });
  enabled = true;
  return true;
}

export function monitoringEnabled(): boolean {
  return enabled;
}

/** Reports an error with the request facts that help a fix and nothing else. Returns the Sentry event id, or null when off. */
export function reportError(error: unknown, context: Record<string, string | number | boolean | undefined> = {}): string | null {
  if (!enabled) return null;
  return Sentry.captureException(error, { extra: context });
}

/** Sends what is queued and waits, so a short script or a shutting down process does not lose its last event. */
export async function flushMonitoring(timeoutMs = 5000): Promise<boolean> {
  return enabled ? Sentry.flush(timeoutMs) : true;
}

export { Sentry };
