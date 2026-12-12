// Run with: npm test (node's built in test runner through tsx). Covers the pure helpers and the GraphQL client against
// a stand-in fetch, so no server and no device is needed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, cancelRun, getWorkflow, listWorkflows, startRun } from "../src/api";
import { formatDuration, isFinal, pollInterval, progressFraction, runLabel, type RunLike } from "../src/progress";

const run = (over: Partial<RunLike> = {}): RunLike => ({ state: "RUNNING", completedSteps: [], totalSteps: 4, cancelRequested: false, error: null, ...over });

test("progressFraction counts finished steps and caps at one", () => {
  assert.equal(progressFraction(run({ completedSteps: ["a", "b"] })), 0.5);
  assert.equal(progressFraction(run({ completedSteps: ["a", "b", "c", "d", "e"] })), 1);
  assert.equal(progressFraction(run({ totalSteps: 0 })), 0);
  assert.equal(progressFraction(run({ state: "COMPLETED", completedSteps: [] })), 1);
});

test("a failed run keeps the share of steps that did finish", () => {
  assert.equal(progressFraction(run({ state: "FAILED", completedSteps: ["a"] })), 0.25);
});

test("runLabel says Cancelling until the run is final", () => {
  assert.deepEqual(runLabel(run({ cancelRequested: true })), { text: "Cancelling", tone: "warn" });
  assert.deepEqual(runLabel(run({ state: "CANCELLED", cancelRequested: true })), { text: "Cancelled", tone: "warn" });
  assert.deepEqual(runLabel(run({ completedSteps: ["a"] })), { text: "Running 1 of 4", tone: "active" });
});

test("pollInterval is fast while a run is moving and slow once all are final", () => {
  assert.equal(pollInterval(["COMPLETED", "RUNNING"]), 1000);
  assert.equal(pollInterval(["QUEUED"]), 1000);
  assert.equal(pollInterval(["COMPLETED", "FAILED", "CANCELLED", "TIMED_OUT"]), 5000);
  assert.equal(pollInterval([]), 5000);
  assert.ok(isFinal("TIMED_OUT") && !isFinal("QUEUED"));
});

test("formatDuration uses seconds, then minutes, and nothing before the start", () => {
  const now = new Date("2026-12-13T10:00:00Z");
  assert.equal(formatDuration(null, null, now), null);
  assert.equal(formatDuration("2026-12-13T09:59:48Z", null, now), "12 s");
  assert.equal(formatDuration("2026-12-13T09:57:55Z", "2026-12-13T10:00:00Z", now), "2 min 5 s");
});

const reply = (body: unknown, status = 200): typeof fetch => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

test("gql sends the query and variables as JSON and unwraps data", async () => {
  let seen: { url: string; body: string } | null = null;
  const f = (async (url: string, init: RequestInit) => {
    seen = { url, body: String(init.body) };
    return new Response(JSON.stringify({ data: { workflows: { edges: [] } } }));
  }) as unknown as typeof fetch;
  assert.deepEqual(await listWorkflows(f, "http://x/graphql"), []);
  assert.equal(seen!.url, "http://x/graphql");
  assert.match(seen!.body, /workflows\(first: 50\)/);
});

test("a network failure, a bad status and GraphQL errors each become an ApiError with a code", async () => {
  const down = (async () => {
    throw new TypeError("Network request failed");
  }) as unknown as typeof fetch;
  await assert.rejects(listWorkflows(down, "http://x/graphql"), (e: ApiError) => e.code === "NETWORK" && /http:\/\/x\/graphql/.test(e.message));
  await assert.rejects(listWorkflows(reply({}, 502), "http://x"), (e: ApiError) => e.code === "HTTP");
  await assert.rejects(listWorkflows(reply({ errors: [{ message: "boom" }] }), "http://x"), (e: ApiError) => e.code === "GRAPHQL" && e.message === "boom");
});

test("getWorkflow returns null for an unknown id and splits the runs out", async () => {
  assert.equal(await getWorkflow("nope", reply({ data: { workflow: null } }), "http://x"), null);
  const wf = { id: "w", name: "n", description: null, steps: [], runCount: 1, lastRun: null, runs: { edges: [{ node: { id: "r" } }] } };
  const got = await getWorkflow("w", reply({ data: { workflow: wf } }), "http://x");
  assert.equal(got!.runs[0]!.id, "r");
  assert.equal("runs" in got!.workflow, false);
});

test("startRun and cancelRun return the Run and turn the user error members into ApiError", async () => {
  const ok = { id: "r1", state: "QUEUED" };
  assert.equal((await startRun("w", reply({ data: { startRun: { __typename: "Run", ...ok } } }), "http://x")).id, "r1");
  const notFound = { __typename: "NotFoundError", message: "workflow not found", code: "NOT_FOUND" };
  await assert.rejects(startRun("w", reply({ data: { startRun: notFound } }), "http://x"), (e: ApiError) => e.code === "NOT_FOUND" && e.message === "workflow not found");
  const conflict = { __typename: "ConflictError", message: "run already finished", code: "CONFLICT" };
  await assert.rejects(cancelRun("r", reply({ data: { cancelRun: conflict } }), "http://x"), (e: ApiError) => e.code === "CONFLICT");
  assert.equal((await cancelRun("r", reply({ data: { cancelRun: { __typename: "Run", ...ok } } }), "http://x")).id, "r1");
});
