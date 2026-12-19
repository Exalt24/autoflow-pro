// Sends one deliberate error to Sentry and prints its event id: node dist/src/monitoring/check.js
// Run it from the built code (npm run sentry:check) after npm run sentry:release, so the stack trace in Sentry reads in
// this TypeScript file through the uploaded source map. Needs SENTRY_DSN and SENTRY_RELEASE.
import { flushMonitoring, initMonitoring, reportError } from "./sentry.js";

function parseWorkflowStep(raw: string): { id: string } {
  const step = JSON.parse(raw) as { id?: string };
  if (!step.id) throw new Error("deliberate check: a workflow step arrived without an id");
  return { id: step.id };
}

if (!initMonitoring()) {
  console.error("SENTRY_DSN is not set, nothing was sent");
  process.exit(1);
}

try {
  parseWorkflowStep('{"type":"click"}');
} catch (error) {
  const eventId = reportError(error, { check: "sentry-check" });
  const flushed = await flushMonitoring(10000);
  console.log(JSON.stringify({ eventId, flushed, release: process.env.SENTRY_RELEASE ?? null }));
  process.exit(flushed ? 0 : 1);
}
