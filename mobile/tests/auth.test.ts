// Run with: npm test. The sign in token, the 401 answer, the request timeout and the retry rule, against a stand-in fetch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, gql, isUnauthenticated, listWorkflows, setAuthToken, startRun, verifyToken } from "../src/api";
import { shouldRetry } from "../src/retry";

const okBody = { data: { workflows: { edges: [] } } };

function recorder(status = 200, body: unknown = okBody) {
  const seen: Array<Record<string, string>> = [];
  const f = (async (_url: string, init: RequestInit) => {
    seen.push(init.headers as Record<string, string>);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { f, seen };
}

test("a stored token is sent as a bearer header, and nothing is sent without one", async () => {
  const { f, seen } = recorder();
  setAuthToken(null);
  await listWorkflows(f, "http://x");
  setAuthToken("abc123");
  await listWorkflows(f, "http://x");
  setAuthToken(null);
  assert.equal(seen[0]!.authorization, undefined);
  assert.equal(seen[1]!.authorization, "Bearer abc123");
});

test("a 401 becomes UNAUTHENTICATED and is not retried", async () => {
  const { f } = recorder(401, { errors: [{ message: "Sign in required" }] });
  await assert.rejects(listWorkflows(f, "http://x"), (e: ApiError) => e.code === "UNAUTHENTICATED");
  assert.equal(isUnauthenticated(new ApiError("x", "UNAUTHENTICATED")), true);
  assert.equal(isUnauthenticated(new ApiError("x", "HTTP")), false);
  assert.equal(shouldRetry(0, new ApiError("x", "UNAUTHENTICATED")), false);
});

test("verifyToken sends the token it is given, not the stored one", async () => {
  const { f, seen } = recorder();
  setAuthToken("stored");
  await verifyToken("typed", f, "http://x");
  setAuthToken(null);
  assert.equal(seen[0]!.authorization, "Bearer typed");
});

test("a server that never answers ends in TIMEOUT once the time is up", async () => {
  const hang = ((_url: string, init: RequestInit) =>
    new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    })) as unknown as typeof fetch;
  const started = Date.now();
  await assert.rejects(gql("query { x }", {}, hang, "http://x", { timeoutMs: 40 }), (e: ApiError) => e.code === "TIMEOUT");
  assert.ok(Date.now() - started < 1000);
});

test("a dropped connection is NETWORK, not TIMEOUT", async () => {
  const down = (async () => {
    throw new TypeError("Network request failed");
  }) as unknown as typeof fetch;
  await assert.rejects(gql("query { x }", {}, down, "http://x", { timeoutMs: 5000 }), (e: ApiError) => e.code === "NETWORK");
});

test("shouldRetry gives a dropped connection, a timeout and a server error one more try, and an answer that said no none", () => {
  for (const code of ["NETWORK", "TIMEOUT", "HTTP"]) {
    assert.equal(shouldRetry(0, new ApiError("x", code)), true, code);
    assert.equal(shouldRetry(1, new ApiError("x", code)), false, `${code} second failure`);
  }
  assert.equal(shouldRetry(0, new ApiError("x", "GRAPHQL")), false);
  assert.equal(shouldRetry(0, new ApiError("x", "EMPTY")), false);
});

test("a mutation is sent once: a failed startRun is reported, not repeated", async () => {
  let calls = 0;
  const down = (async () => {
    calls++;
    throw new TypeError("Network request failed");
  }) as unknown as typeof fetch;
  await assert.rejects(startRun("w", down, "http://x"), (e: ApiError) => e.code === "NETWORK");
  assert.equal(calls, 1);
});
