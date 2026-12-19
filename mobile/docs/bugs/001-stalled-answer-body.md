---
status: fixed
found: 2026-12-19
---

# 001: a stalled answer body surfaces as a raw "Aborted" message

## What happens

`gql()` in `src/api.ts` wraps the `fetch` call in a `try` and turns a failure into an `ApiError` (`TIMEOUT` or `NETWORK`). The read of the answer's body, `await res.json()`, sat outside that `try`. The eight second timer covers the body too, by design, so on a runtime whose `fetch` resolves as soon as the headers arrive (Node, Expo web, a future React Native) a stall in the body aborts the body read and `res.json()` rejects with a raw `AbortError`: `This operation was aborted`. A gateway error page with status 200 failed the same way with a raw `SyntaxError`: `Unexpected token '<'`. Neither was an `ApiError`, so the retry rule, the screens and the error report all saw an error without a code.

## Where it shows and where it does not

- Unit: `tests/body-timeout.test.ts` uses a fetch stand-in that answers 200 and never finishes the body. It failed with `AbortError: This operation was aborted` before the fix.
- Android emulator (Expo Go 58, React Native's own `fetch`): not visible. That `fetch` only resolves once the whole body has arrived, so the same stall already surfaced as the plain `The server did not answer within 8 seconds` (screenshot in `docs/test-runs/`). The bug that does show on the emulator is [002](002-lost-start-answer.md).

## Fix

The body read is inside the same error handling: an aborted read becomes `TIMEOUT` with the same message as a stalled answer, and a body that is not JSON becomes `BAD_BODY` with the plain message `The server sent an answer the app could not read`. `BAD_BODY` is not retried (a second try at a proxy error page gets the same page) and is reported to Sentry, since it points at a broken server or proxy.
