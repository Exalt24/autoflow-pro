# Railway deploy of the GraphQL demo server

The in-memory GraphQL demo server (`backend/src/graphql/demoMain.ts`, the one the phone client talks to) is deployed to Railway on a free plan with no card. It keeps the workflows and runs in memory and moves each run through its steps on timers, so it needs no Supabase, Redis or Temporal.

- URL: https://autoflow-graphql-demo-production.up.railway.app (`GET /health` is open and answers `{"status":"ok","service":"autoflow-graphql"}`; `/graphql` answers 401 without the bearer token, and the token is not published here).
- Files: `backend/Dockerfile.demo` (build with `tsc`, run `node dist/src/graphql/demoMain.js`) and `backend/railway.json` (builder, Dockerfile path, health check on `/health`).
- Deploy: `railway up --service autoflow-graphql-demo --ci` from `backend/` with an account token. The service has one variable, `DEMO_ACCESS_TOKEN`; Railway sets `PORT` and the server binds `0.0.0.0` when `PORT` is present.

## What was run on 2026-12-19

- The first two deploys crashed at start. The image used `backend/Dockerfile`, which starts the full API, and `logger.ts` also imported `config/environment.ts`, which demands Supabase and Redis settings. The logger now reads only `NODE_ENV`, and `Dockerfile.demo` starts the demo server.
- After the fix: `GET /health` answered 200, the workflow list answered with the four demo workflows when called with the token and 401 without it, and a run started on Quick check through the live URL went from QUEUED to COMPLETED within 9 seconds.

## Limits

- The free plan runs the service serverless: it sleeps after 5 to 10 minutes without outbound traffic and the first request afterwards waits for it to wake. The plan includes $5 of usage a month and stops the service when that is spent.
- The store is memory, so a restart empties the run list.
- One shared bearer token, no user accounts. The phone client's own `src/api.ts`, run from Node against the live URL, listed the four workflows and mapped a wrong token to its unauthenticated error. The emulator runs in the README used the local server, not this one.
