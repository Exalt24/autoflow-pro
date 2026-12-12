// Pure helpers for how a run is shown on the phone. No React in here, so node can test them.

export type RunState = "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED" | "TIMED_OUT";

export interface RunLike {
  state: RunState;
  completedSteps: string[];
  totalSteps: number;
  cancelRequested: boolean;
  error: string | null;
}

export const FINAL_STATES: ReadonlySet<RunState> = new Set(["COMPLETED", "FAILED", "CANCELLED", "TIMED_OUT"]);

export function isFinal(state: RunState): boolean {
  return FINAL_STATES.has(state);
}

/** Share of steps done, from 0 to 1. A run with no steps is 0, and a COMPLETED run is always 1. */
export function progressFraction(run: Pick<RunLike, "state" | "completedSteps" | "totalSteps">): number {
  if (run.state === "COMPLETED") return 1;
  if (run.totalSteps <= 0) return 0;
  return Math.min(1, run.completedSteps.length / run.totalSteps);
}

export type Tone = "neutral" | "active" | "good" | "bad" | "warn";

export function runLabel(run: RunLike): { text: string; tone: Tone } {
  if (run.cancelRequested && !isFinal(run.state)) return { text: "Cancelling", tone: "warn" };
  switch (run.state) {
    case "QUEUED":
      return { text: "Queued", tone: "neutral" };
    case "RUNNING":
      return { text: `Running ${run.completedSteps.length} of ${run.totalSteps}`, tone: "active" };
    case "COMPLETED":
      return { text: "Completed", tone: "good" };
    case "FAILED":
      return { text: "Failed", tone: "bad" };
    case "CANCELLED":
      return { text: "Cancelled", tone: "warn" };
    case "TIMED_OUT":
      return { text: "Timed out", tone: "bad" };
  }
}

/** How long the screen waits before asking again: quick while something moves, slow when everything is settled. */
export function pollInterval(states: readonly RunState[]): number {
  return states.some((s) => !isFinal(s)) ? 1000 : 5000;
}

/** "12 s", "2 min 5 s": the run time, or null while it has not started. */
export function formatDuration(startedAt: string | null, finishedAt: string | null, now: Date): string | null {
  if (!startedAt) return null;
  const end = finishedAt ? new Date(finishedAt) : now;
  const total = Math.max(0, Math.round((end.getTime() - new Date(startedAt).getTime()) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes} min ${seconds} s` : `${seconds} s`;
}
