// Run with: npm test. Which errors the phone sends to Sentry and which it only shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../src/api";
import { shouldReport } from "../src/errorReport";

test("a bug is reported", () => {
  assert.equal(shouldReport(new TypeError("undefined is not an object")), true);
});

test("a broken server is reported", () => {
  assert.equal(shouldReport(new ApiError("The server answered 502", "HTTP")), true);
});

test("the everyday trouble of a phone on a weak signal is shown to the person and not reported", () => {
  for (const code of ["NETWORK", "TIMEOUT", "UNAUTHENTICATED", "GRAPHQL", "EMPTY"]) {
    assert.equal(shouldReport(new ApiError("x", code)), false, code);
  }
});
