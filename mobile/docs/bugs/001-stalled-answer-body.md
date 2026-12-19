---
status: fixed
found: 2026-12-19
---

# 001: a stalled answer shows a raw "Aborted" message

## What the person sees

Tap Start a run on a weak signal. The phone waits, and after eight seconds the screen under the button reads `This operation was aborted` (or on a proxy error page `Unexpected token '<', "<html>Bad "... is not valid JSON`). A stalled answer that never reached the phone reads `The server did not answer within 8 seconds`, which tells the person to check the connection. The raw text tells them nothing, and for Start it is the worst moment to be vague: the server may already have started the run, so a second tap starts another one.

## Cause

`gql()` in `src/api.ts` wraps the `fetch` call in a `try` and turns a failure into an `ApiError` (`TIMEOUT` or `NETWORK`). The read of the answer's body, `await res.json()`, sat outside that `try`. The eight second timer covers the body too, by design, so when the headers arrive and the body stalls, the timer aborts the body read and `res.json()` rejects with a raw `AbortError`. Nothing turned that into an `ApiError`, so the query client's retry rule, the screens and the error report all saw an error without a code.

An answer that is not JSON (a gateway error page with status 200) failed the same way with a raw `SyntaxError`.

## Reproduce

- Unit: `npm test` runs `tests/body-timeout.test.ts` with a fetch stand-in that answers 200 and then never finishes the body. Before the fix it failed with `AbortError: This operation was aborted`.
- Emulator: `node tools/stall-proxy.mjs` sits between the phone and the demo server and holds back the second half of the answer to a `startRun` request, as a dropped signal does. With the proxy on, Start a run shows the message above.

## Fix

The body read is inside the same error handling: an aborted read becomes `TIMEOUT` with the same message as a stalled answer, and a body that is not JSON becomes `BAD_BODY` with the plain message `The server sent an answer the app could not read`. `BAD_BODY` is not retried (a read is retried once for a timeout or a server error, and a second try at a proxy error page gets the same page) and it is reported to Sentry, since it points at a broken server or proxy.

## Verified

`tests/body-timeout.test.ts` passes, and the emulator run with the stall proxy (screenshots in `docs/test-runs/`) shows the plain timeout message after the fix.
