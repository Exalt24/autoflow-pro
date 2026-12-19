// Run with: npm test. Regression tests for docs/bugs/002-lost-start-answer.md: a Start whose answer was lost on the way.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, getWorkflow, startRun, type RunSummary } from "../src/api";
import { startOnce } from "../src/startRun";

const run = (id: string): RunSummary => ({ id, state: "QUEUED", createdAt: "2026-12-19T00:00:00Z", startedAt: null, finishedAt: null, completedSteps: [], totalSteps: 3, error: null, cancelRequested: false });
const lost = () => new ApiError("The server did not answer within 8 seconds", "TIMEOUT");

test("a lost answer with the run already listed is a started run, and no second start is sent", async () => {
  let starts = 0;
  const out = await startOnce(new Set(["r1"]), {
    start: async () => {
      starts++;
      throw lost();
    },
    runs: async () => [run("r1"), run("r2")],
  });
  assert.equal(out.kind, "recovered");
  assert.equal(out.run.id, "r2");
  assert.equal(starts, 1);
});

test("a lost answer with no new run keeps the error and tells the person to check the list before tapping again", async () => {
  await assert.rejects(
    startOnce(new Set(["r1"]), {
      start: async () => {
        throw lost();
      },
      runs: async () => [run("r1")],
    }),
    (e: unknown) => e instanceof ApiError && e.code === "TIMEOUT" && /did not answer within 8 seconds/.test(e.message) && /check the list before/i.test(e.message),
  );
});

test("an error that is not a lost answer passes through untouched and the runs are not read", async () => {
  for (const code of ["UNAUTHENTICATED", "GRAPHQL", "HTTP", "EMPTY"]) {
    let read = false;
    await assert.rejects(
      startOnce(new Set(), {
        start: async () => {
          throw new ApiError("nope", code);
        },
        runs: async () => {
          read = true;
          return [];
        },
      }),
      (e: unknown) => e instanceof ApiError && e.code === code && e.message === "nope",
    );
    assert.equal(read, false, code);
  }
});

test("when the runs cannot be read either, the original error is the one shown", async () => {
  await assert.rejects(
    startOnce(new Set(), {
      start: async () => {
        throw lost();
      },
      runs: async () => {
        throw new ApiError("Cannot reach the server", "NETWORK");
      },
    }),
    (e: unknown) => e instanceof ApiError && e.code === "TIMEOUT" && e.message === "The server did not answer within 8 seconds",
  );
});

test("a start that worked is a started run", async () => {
  const out = await startOnce(new Set(), { start: async () => run("r1"), runs: async () => [] });
  assert.equal(out.kind, "started");
});

test("against a stand-in server that keeps the run and drops the answer, one tap leaves one run and a recovered start", async () => {
  const runs: RunSummary[] = [];
  const server = (async (_url: string, init: RequestInit) => {
    const { query } = JSON.parse(String(init.body)) as { query: string };
    if (query.includes("startRun")) {
      runs.push(run(`r${runs.length + 1}`)); // the server did the work...
      throw new TypeError("Network request failed"); // ...and the phone never heard
    }
    const workflow = { id: "w1", name: "Quick check", description: null, steps: [], runCount: runs.length, lastRun: null, runs: { edges: runs.map((node) => ({ node })) } };
    return new Response(JSON.stringify({ data: { workflow } }), { status: 200 });
  }) as unknown as typeof fetch;

  const known = new Set<string>();
  const out = await startOnce(known, {
    start: () => startRun("w1", server, "http://x"),
    runs: async () => (await getWorkflow("w1", server, "http://x"))?.runs ?? [],
  });
  assert.equal(out.kind, "recovered");
  assert.equal(runs.length, 1);
});
