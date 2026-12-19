// The flow behind the Start a run button, apart from React so node can test it.
// A lost answer (TIMEOUT or NETWORK) says the phone did not hear back, not that the server did nothing, so before the
// screen calls it a failure the runs are read once: a run that was not listed at the tap means the start worked.
import { ApiError, type RunSummary } from "./api";

export interface StartDeps {
  /** Sends the start request. */
  start(): Promise<RunSummary>;
  /** Reads the workflow's runs again. */
  runs(): Promise<RunSummary[]>;
}

export type StartOutcome = { kind: "started"; run: RunSummary } | { kind: "recovered"; run: RunSummary };

function isLostAnswer(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.code === "TIMEOUT" || error.code === "NETWORK");
}

/** Starts a run once. It never sends a second start by itself; a person taps again only after reading the screen. */
export async function startOnce(knownRunIds: ReadonlySet<string>, deps: StartDeps): Promise<StartOutcome> {
  try {
    return { kind: "started", run: await deps.start() };
  } catch (error) {
    if (!isLostAnswer(error)) throw error;
    let after: RunSummary[];
    try {
      after = await deps.runs();
    } catch {
      throw error;
    }
    // The newest run the screen did not show at the tap is the one this tap made.
    const made = after.find((r) => !knownRunIds.has(r.id));
    if (made) return { kind: "recovered", run: made };
    throw new ApiError(`${error.message}. No new run shows yet, so check the list before tapping again`, error.code);
  }
}
