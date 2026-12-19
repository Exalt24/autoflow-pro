// Error monitoring with Sentry. Nothing is sent unless EXPO_PUBLIC_SENTRY_DSN is set at build time, so a plain
// `expo start`, the tests and the emulator flows stay silent. Source maps for a release build are uploaded by
// `npm run sentry:sourcemaps` (see the README), under the same release name the app reports here.
import * as Sentry from "@sentry/react-native";
import { shouldReport } from "./errorReport";

let enabled = false;

export function initMonitoring(): boolean {
  const dsn = process.env.EXPO_PUBLIC_SENTRY_DSN;
  if (!dsn) return false;
  Sentry.init({
    dsn,
    release: process.env.EXPO_PUBLIC_SENTRY_RELEASE,
    environment: process.env.EXPO_PUBLIC_SENTRY_ENVIRONMENT ?? (__DEV__ ? "development" : "production"),
    // Errors only. Personal data stays off at Sentry's default: no IP address, no request bodies.
    tracesSampleRate: 0,
  });
  enabled = true;
  return true;
}

/** Reports an error the app did not expect. Returns the event id, or null when monitoring is off or the error is an everyday one. */
export function reportError(error: unknown, where: string): string | null {
  if (!enabled || !shouldReport(error)) return null;
  return Sentry.captureException(error, { tags: { where } });
}

/** One deliberate error, to prove the route from a phone to Sentry: set EXPO_PUBLIC_SENTRY_CHECK=1 for that run only. */
export function sendCheckEvent(): string | null {
  if (!enabled || process.env.EXPO_PUBLIC_SENTRY_CHECK !== "1") return null;
  try {
    JSON.parse("{not json from the workflow list");
  } catch (error) {
    const id = Sentry.captureException(error, { tags: { where: "sentry-check" } });
    console.log(`SENTRY-CHECK event id ${id}`);
    return id;
  }
  return null;
}

export { Sentry };
