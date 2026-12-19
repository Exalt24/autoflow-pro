---
status: fixed
found: 2026-12-19
---

# 002: a Start whose answer was lost looks like a failure, and a second tap starts a second run

## What the person sees

Open a workflow, tap Start a run on a weak signal. The server starts the run, but the answer takes longer than eight seconds to come back. The screen shows a red `The server did not answer within 8 seconds` and the Start button is live again. A run is already listed under that message. The person reads the red line as "nothing happened" and taps again, and the second tap starts a second run. This is the receipt problem in miniature: the server did the work, the phone never heard.

Reproduced on the emulator: with the stall proxy between the phone and the demo server, the first screenshot after the timeout (`docs/test-runs/002-before.png`) shows the red timeout line above a Completed run.

## Cause

`app/workflow/[id].tsx` runs `startRun(id)` in a mutation. A `TIMEOUT` or `NETWORK` error from it only says the answer did not arrive, not that the run did not start, but the screen treats it like any other failure: it shows the message and re-enables the button. Nothing looks at the run list to see whether a run appeared.

## Reproduce

- Unit: `tests/lost-start.test.ts` runs the start flow against a stand-in server that creates the run and then holds the answer back. Before the fix the flow reported a failure with the run already there.
- Emulator: `node tools/stall-proxy.mjs`, then `adb reverse tcp:4000 tcp:4001`, sign in with the demo token and tap Start a run on Quick check.

## Verified

`npm test` passes 27 of 27 (6 in `tests/lost-start.test.ts`, which failed 3 of 6 before the fix). On the Android emulator the same tap now shows `The run did start, the answer got lost on the way.` with one new run in the list (`docs/test-runs/002-after.png`, run note `docs/test-runs/002-run-note.txt`). This was run on an emulator, not on a physical phone.

## Fix

`src/startRun.ts` (`startOnce`) wraps the start. When the answer is lost (`TIMEOUT` or `NETWORK`) it reads the workflow's runs once and compares them with the run ids the screen already showed at the tap. A run that was not there before means the start worked: the screen says so (`The run did start, the answer got lost on the way`) and does not call it a failure. When no new run shows, the error stays, with one added sentence telling the person to check the list before tapping again. Any other error (a wrong token, a user error from the server) is passed through untouched, and it never calls `startRun` a second time on its own.
