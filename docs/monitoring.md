# Error monitoring with Sentry

Both the API and the phone client report unexpected errors to Sentry, one project each (`autoflow-pro-api` for the Node API, `autoflow-pro-mobile` for the React Native app) in a free Sentry account on the EU region (`de.sentry.io`). Nothing is sent unless a DSN is set, so a clone with no Sentry account behaves as before.

## API (`backend/`)

- `src/monitoring/sentry.ts` starts `@sentry/node` when `SENTRY_DSN` is set. Performance tracing is off (`tracesSampleRate: 0`), the release comes from `SENTRY_RELEASE` and the environment from `SENTRY_ENVIRONMENT` or `NODE_ENV`.
- Fastify's error handler reports every 5xx. In the GraphQL server the masked-errors hook reports an error that is a bug in a resolver and answers the client with `Unexpected error.`; a `GraphQLError` (a client mistake such as a bad id) is answered as a user error and is not reported.
- `npm run test:sentry` runs 8 checks over a stand-in transport: off without a DSN, a resolver bug reaches Sentry once with the release on the event, a client mistake is answered and not reported. Breaking the `GraphQLError` guard turns the last check red.
- `npm run sentry:release` builds, creates the release `autoflow-pro-api@<commit>`, injects debug ids into `dist`, uploads the 93 files with their maps and finalizes the release.

Run against the real project on 2026-12-19: `npm run sentry:check` sent one deliberate error ("deliberate check: a workflow step arrived without an id") with release `autoflow-pro-api@9b12c120c0b5` and environment `verification`. Event id `5e2635a9c37547e4b71d266f5afc1630`, read back through the Sentry API with its frames resolved to `src/monitoring/check.ts`, function `parseWorkflowStep`, line 8.

## Phone client (`mobile/`)

- `src/monitoring.ts` starts `@sentry/react-native` when `EXPO_PUBLIC_SENTRY_DSN` is set; `app/_layout.tsx` wraps the root and reports query errors.
- `src/errorReport.ts` decides what is reported. A wrong token, a timeout, a dropped connection and a user error from the server are ordinary and stay out; an HTTP failure, an unreadable body and any error that is not an `ApiError` go in.
- `npm run sentry:sourcemaps` exports the Android bundle as plain JavaScript with maps, creates the release `autoflow-pro-mobile@<commit>`, injects debug ids, uploads and finalizes.

Run on 2026-12-19: Expo Go 58 on an Android emulator sent one deliberate check event (`EXPO_PUBLIC_SENTRY_CHECK=1`): event id `6784ed74dca946abbd0881f252eb14a2`, release `autoflow-pro-mobile@89e2f2c`, environment `verification`, frames in `app/_layout.tsx` and `src/monitoring.ts`. That bundle came from the Metro dev server, so its frames resolved without an uploaded map. A separate export was uploaded as release `autoflow-pro-mobile@5395a39` (1 bundle with its map, finalized); no event from that exported bundle was read back, because it was not installed on a device.

## Not covered

- No alert rules or notification routing are configured, so a report waits in the Sentry inbox.
- The phone check ran in Expo Go on an emulator. There is no store build and no iOS build.
- `sendDefaultPii` is not set in either SDK (its default is off), and the code attaches no user, request body or token to an event. Release names carry the commit they were built from; two of them predate a rebase of this repository's history, so those short hashes no longer match `git log`.
