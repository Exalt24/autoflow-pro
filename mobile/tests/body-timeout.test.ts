// Run with: npm test. Regression test for docs/bugs/001-stalled-answer-body.md: the server sends the answer's headers and
// then stalls while sending the body (what a phone sees when the signal drops in the middle of an answer).
import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, gql } from "../src/api";
import { shouldRetry } from "../src/retry";

/** A fetch stand-in whose answer has status 200 and then never finishes its body until the request is aborted. */
function stalledBody(): typeof fetch {
  return (async (_url: string, init: RequestInit) => {
    const signal = init.signal as AbortSignal;
    return {
      ok: true,
      status: 200,
      json: () =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
        }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

/** A fetch stand-in that answers 200 with something that is not JSON, as a proxy error page does. */
function notJson(): typeof fetch {
  return (async () => new Response("<html>Bad gateway</html>", { status: 200 })) as unknown as typeof fetch;
}

test("a body that stalls past the timeout becomes the same TIMEOUT error as a stalled answer", async () => {
  await assert.rejects(
    gql("query { workflows { edges { node { id } } } }", {}, stalledBody(), "http://x", { timeoutMs: 50 }),
    (e: unknown) => e instanceof ApiError && e.code === "TIMEOUT" && /did not answer within/.test(e.message),
  );
});

test("an answer that is not JSON is a BAD_BODY error with a plain message and is not retried", async () => {
  await assert.rejects(
    gql("query { workflows { edges { node { id } } } }", {}, notJson(), "http://x"),
    (e: unknown) => e instanceof ApiError && e.code === "BAD_BODY" && !/Unexpected token|JSON/.test(e.message),
  );
  assert.equal(shouldRetry(0, new ApiError("x", "BAD_BODY")), false);
});
