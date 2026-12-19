// A GraphQL server that needs no Temporal, for trying a client on a laptop or a phone emulator: node dist/src/graphql/demoMain.js
// It keeps runs in memory like main.ts, but a SimulatedLauncher moves each run through its steps on timers instead of a
// Temporal worker, so the run list changes while a client is watching. Nothing here executes a browser step.
// GRAPHQL_HOST defaults to 127.0.0.1; an emulator reaches it through `adb reverse tcp:4000 tcp:4000`.
import type { RunLauncher } from "../temporal/client.js";
import type { ArchiveRecord, RunInput, RunStatus } from "../temporal/types.js";
import { initMonitoring } from "../monitoring/sentry.js";
import { buildServer } from "./server.js";
import { MemoryRunStore } from "./store.js";

const STEP_MS = Number(process.env.DEMO_STEP_MS ?? 1500);

interface Live {
  input: RunInput;
  done: string[];
  timer: NodeJS.Timeout | null;
  cancelled: boolean;
  started: boolean;
}

export class SimulatedLauncher implements RunLauncher {
  private readonly live = new Map<string, Live>();

  constructor(private readonly store: MemoryRunStore) {}

  async start(input: RunInput): Promise<{ workflowId: string }> {
    const run: Live = { input, done: [], timer: null, cancelled: false, started: false };
    this.live.set(input.runId, run);
    // The first tick moves the run from QUEUED to RUNNING, each later tick finishes one step.
    run.timer = setTimeout(() => this.tick(run), 600);
    return { workflowId: `run-${input.runId}` };
  }

  async cancel(runId: string): Promise<void> {
    const run = this.live.get(runId);
    if (!run) return;
    run.cancelled = true;
    // The run reaches CANCELLED a moment after the signal, as it does with Temporal.
    if (run.timer) clearTimeout(run.timer);
    run.timer = setTimeout(() => this.finish(run, "cancelled"), 400);
  }

  async status(runId: string): Promise<RunStatus> {
    const run = this.live.get(runId);
    if (!run) throw new Error(`no run ${runId}`);
    return { runId, state: "running", currentStep: run.done.length, totalSteps: run.input.steps.length, completedSteps: [...run.done] };
  }

  private tick(run: Live): void {
    if (run.cancelled) return;
    if (!run.started) {
      run.started = true;
      this.store.started(run.input);
    }
    const next = run.input.steps[run.done.length];
    if (!next) return this.finish(run, "completed");
    // A step whose id starts with "broken" fails, so a client can show a FAILED run.
    if (next.id.startsWith("broken")) return this.finish(run, "failed", `step ${next.id} failed after 4 attempts`);
    // A step whose id starts with "slow" takes ten times as long, so there is time to press cancel.
    const wait = next.id.startsWith("slow") ? STEP_MS * 10 : STEP_MS;
    run.timer = setTimeout(() => {
      if (run.cancelled) return;
      run.done.push(next.id);
      this.store.stepDone(run.input.runId, next.id);
      this.tick(run);
    }, wait);
  }

  private finish(run: Live, state: ArchiveRecord["state"], error?: string): void {
    const record: ArchiveRecord = {
      runId: run.input.runId,
      workflowId: run.input.workflowId,
      userId: run.input.userId,
      state,
      completedSteps: [...run.done],
      ...(error ? { error } : {}),
    };
    this.store.finished(record, `demo/${run.input.runId}.json`);
    this.live.delete(run.input.runId);
  }
}

async function main(): Promise<void> {
  initMonitoring();
  // A host such as Railway names the port PORT and needs the server on 0.0.0.0; GRAPHQL_PORT and GRAPHQL_HOST still win.
  const port = Number(process.env.GRAPHQL_PORT ?? process.env.PORT ?? 4000);
  const host = process.env.GRAPHQL_HOST ?? (process.env.PORT ? "0.0.0.0" : "127.0.0.1");
  const store = new MemoryRunStore();
  const seed = (name: string, description: string, steps: Array<[string, string]>) =>
    store.createWorkflow({ name, description, steps: steps.map(([id, type]) => ({ id, type })) });
  await seed("Quick check", "Three steps that all work.", [["open", "navigate"], ["read", "extract"], ["shot", "screenshot"]]);
  await seed("Price watch", "Open a product page, read the price, take a screenshot, log it.", [["open", "navigate"], ["price", "extract"], ["shot", "screenshot"], ["log", "extract"]]);
  await seed("Slow job", "A slow wait step, to try the cancel button.", [["open", "navigate"], ["slow-wait", "wait"], ["done", "screenshot"]]);
  await seed("Broken page", "The click step always fails, so the run ends FAILED.", [["open", "navigate"], ["broken-click", "click"]]);

  const accessToken = process.env.DEMO_ACCESS_TOKEN || undefined;
  const app = await buildServer({ store, launcher: new SimulatedLauncher(store), accessToken });
  await app.listen({ port, host });
  console.log(`graphql demo up: http://${host}:${port}/graphql (simulated runs, no Temporal${accessToken ? ", bearer token required" : ""})`);
}

if (process.argv[1] && /demoMain\.(ts|js)$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
