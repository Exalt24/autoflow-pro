// The flow behind the Start a run button, apart from React so node can test it.
import type { RunSummary } from "./api";

export interface StartDeps {
  /** Sends the start request. */
  start(): Promise<RunSummary>;
  /** Reads the workflow's runs again. */
  runs(): Promise<RunSummary[]>;
}

export type StartOutcome = { kind: "started"; run: RunSummary } | { kind: "recovered"; run: RunSummary };

export async function startOnce(_knownRunIds: ReadonlySet<string>, deps: StartDeps): Promise<StartOutcome> {
  return { kind: "started", run: await deps.start() };
}
