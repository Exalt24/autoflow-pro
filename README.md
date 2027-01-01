# AutoFlow Pro

Browser automation platform: drag steps onto a canvas, a Playwright worker runs them, and logs stream live.

![AutoFlow Pro running on a local stack: sign in, build a workflow by dragging steps onto the canvas, run it, watch the logs stream, read the extracted data](docs/demo.gif)

*Recorded against a local stack (Supabase CLI, Redis in Docker, a test page served from the same machine). It plays at 2x except for the live run.*

[![CI](https://github.com/Exalt24/autoflow-pro/actions/workflows/ci.yml/badge.svg)](https://github.com/Exalt24/autoflow-pro/actions/workflows/ci.yml) **Proof:** 23 step types and 62 backend test scripts. CI builds the backend and the frontend on every push. It runs the AWS S3 archive target against a local AWS emulator, the RabbitMQ consumer and the telemetry worker against a real broker, the Terraform and Helm files and the Athena client against a stand-in API, the Temporal workflow, the GraphQL API, the Rust CLI, a Nixpacks build, a Python order pipeline against moto and the Supabase Edge Functions against a local stack. The Terraform for a Lambda function behind API Gateway and an EC2 instance was applied once on my own AWS account and destroyed, and the EKS Terraform was applied and destroyed the same way.

It runs locally with Docker and Node, and the recording above is one such run.

## What it is and why

You build a workflow out of steps (navigate, click, fill, extract, loops, conditionals), and a BullMQ queue hands it to a Playwright worker. A WebSocket pushes logs and progress to the dashboard as it runs. Jobs can run on a cron schedule and pause themselves after consecutive failures. Every row is scoped to its owner with Supabase Row Level Security. I built it to wire a visual editor, a job queue and a browser worker into one product end to end.

## What it does

- Visual builder with React Flow and 23 step types. The types are navigate, click, fill, extract, wait, screenshot, scroll and hover. They also include key press, run JavaScript, conditional, loop and variables. The last are file download, drag and drop, cookies, localStorage, dropdown, and right and double click.
- Cron scheduling with presets and failure monitoring.
- Live monitoring over Socket.IO with automatic reconnection.
- Analytics: execution trends, success rates, error analysis.
- Optional archival of old executions to Cloudflare R2 (the default) or AWS S3, chosen with `ARCHIVE_PROVIDER`. It stays off until the matching settings are present.
- A Supabase Edge Function, `execution-summary` (Deno, `supabase/functions/`), returns a signed-in user's execution counts per workflow. It builds its client from the caller's own token and the anon key, so the same row level security policy that guards the tables decides which rows it can read. Tests and the run are in the table below.
- GDPR data subject requests (data export, account erasure, log retention) tested with two users on a local Supabase stack.
- A URL policy for the worker's browser (`backend/src/security/urlPolicy.ts`), from a white box audit that found a workflow could make the worker request internal addresses and read the response. Refuses private, loopback, link local and metadata addresses, `file:` URLs and redirects or sub requests that lead there. A proof of concept test failed first and a 23 mutant pass checks the fix: [docs/ssrf-audit.md](docs/ssrf-audit.md).
- A seeded fuzz harness for the webhook signature check (`backend/tests/fuzz-svix.ts`). It signs deliveries, mutates them in about 40 ways and compares the real check with a second strict verifier written separately. The first run found that the check accepted non canonical spellings of the same signature (url safe letters, missing padding, trailing junk, embedded whitespace), so `svix.ts` now accepts only the canonical form. An 11 mutant pass checks the fix and the run records are in `docs/test-runs/`.
- A container hardening checklist for the API image (`deploy/hardening/check_api_container.py`). It builds the image and runs the same checks under Docker's default flags and under dropped capabilities, a read only root, no new privileges and a pid limit, reading each answer from inside the container: not privileged, no Docker socket, not root, no effective capabilities, seccomp active, and mount, user namespace, kernel setting and chown attempts refused. The default run showed a full default capability bounding set and no_new_privs off; the hardened compose file `deploy/hardening/docker-compose.api.yml` fixes both.
- Anti-blocking for the worker (`backend/src/antibot/`): a coherent browser fingerprint per session (user agent from the real build, locale, timezone and viewport by region), a sticky rotating proxy pool through `PROXY_LIST`, and a detection audit that reads the same signals a bot-test page reads. Measured, with its limits, in [docs/antibot.md](docs/antibot.md).
- Memberships: Stripe subscriptions, an identity badge, company claim with staff approval, and Google Calendar sync (next section).

## Memberships: billing, identity, company staff, calendar

![The billing page: annual Pro plan in GBP, a verified identity badge and a scheduled run read back from Google Calendar](docs/membership/billing-overview.png)

**Billing (Stripe).** One Pro plan, monthly or annual, priced in GBP, USD and EUR, paid on Stripe's hosted Checkout and changed or cancelled in the customer portal. The webhook checks the signature over the raw bytes, reads the subscription back from Stripe so a late event cannot overwrite a newer state, and applies each event id once: the ledger row and the change commit in one Postgres function. A full refund of the current invoice, a past due renewal and a deletion all end Pro access. Google Calendar sync is the Pro feature (the API answers 402 without it). Run in Stripe test mode: payment on hosted Checkout, annual switch and cancellation in the portal, and a test clock for the renewal, refund, failed payment and deletion, with `stripe listen` delivering Stripe's own events.

**Identity badge (Stripe Identity).** "Verify my identity" creates a VerificationSession, and the `verified`, `requires_input` and `canceled` webhooks update the record. A database trigger refuses any signed-in user who writes the badge columns, and the tests try by insert, update and upsert. Run in Stripe test mode through Stripe's hosted test flow.

**Company claim and staff.** A user with a confirmed company email claims that domain and becomes its admin; public mail domains are refused. Colleagues with the same domain are queued or added at once, as the admin chose, and the admin screen approves and revokes. The domain is read from the account inside the database, every change writes an audit row, and row level security keeps outsiders out. Run on a local Supabase stack. It relies on Supabase "Confirm email" being on: the local stack has it off, so there every address counts as confirmed.

![The company admin screen with two staff rows and the approval history](docs/membership/company-admin.png)

**Google Calendar sync.** Each scheduled run is written as an event whose id comes from the run id, so a retry cannot make a second one. Changes come back with a `syncToken`, an HTTP 410 triggers a full resync, and rate limits and server errors are retried with exponential backoff. The app asks only for calendars it creates (`calendar.app.created`), and the refresh token is stored encrypted. Run against the real Google Calendar API on a secondary calendar that the script creates and deletes, including a real 410. The consent and callback routes are tested against a stand-in written from Google's documentation; the real run used an already issued token.

| Check | What it runs | Result |
| --- | --- | --- |
| `npm run test:membership-logic` | signatures, event mapping, backoff, 120 random calendar worlds; no database | 45 passed |
| `npm run test:membership-db` | row level security, badge trigger, affiliation, plan gate and calendar routes on local Supabase | 76 passed |
| `npm run test:membership-mutants -- --db` | plants one fault at a time and expects a suite to fail | 14 of 14 caught |
| `npm run membership:e2e` | Playwright through Checkout, the portal, Identity and the company screens | [output](docs/test-runs/2027-01-02-membership-live.txt) |
| `npm run membership:live-stripe` and `membership:live-calendar` | real Stripe test mode events and the real Calendar API | [output](docs/test-runs/2027-01-02-membership-live.txt) |

To turn it on, apply `backend/migrations/003_membership.sql` and set the Stripe and Google values listed in `backend/.env.example`. Without them the rest of the app runs as before.

## Architecture

```mermaid
flowchart TD
    UI["Next.js dashboard<br/>React Flow builder"] -- "REST" --> API["Fastify API"]
    API --> DB[("Supabase<br/>Postgres, Auth, RLS")]
    API -- "enqueue" --> Q[("Redis<br/>BullMQ")]
    Q --> W["Playwright worker"]
    W -- "logs, progress" --> API
    API -- "Socket.IO" --> UI
    API -. "archive" .-> R2[("Cloudflare R2<br/>or AWS S3")]
```

## Phone client (React Native)

`mobile/` is a React Native app on Expo SDK 58 with expo-router and TanStack Query. It lists the workflows from the GraphQL API, opens one to show its runs with a progress bar per run, starts a run and cancels one that is still going. While any run is moving it asks again every second, and every five seconds once all runs are final.

The demo server can require a bearer token (`DEMO_ACCESS_TOKEN`). The app then opens on a sign-in screen, asks the server whether the token is good before it keeps it in the platform's secure store (`expo-secure-store`), and sends it with every request. A 401 sends the user back to the sign-in screen and is never retried. A read that dropped or got no answer within 8 seconds is retried once, and a mutation is sent once, so a double tap on "Start a run" cannot start two runs from a retry.

| Workflows | Run in progress | Cancelled | Failed |
| --- | --- | --- | --- |
| ![The workflow list on an Android emulator, each card with its last run state](mobile/docs/workflows.png) | ![A running Slow job with a Cancel run button](mobile/docs/run-in-progress.png) | ![A Slow job run that ended Cancelled next to an earlier Completed run](mobile/docs/run-cancelled.png) | ![A Broken page run that ended Failed with its error line](mobile/docs/run-failed.png) |

*Recorded in an Android emulator (Expo Go 58, the `rq_test` AVD) against `npm run start:graphql-demo` in `backend/`. That server keeps the same GraphQL schema and run store but moves each run through its steps on timers instead of a Temporal worker, so no browser step runs behind these screens.*

![The sign-in screen on an Android emulator after a wrong token: the field is masked and the line under it reads That token was not accepted](mobile/docs/sign-in-rejected.png)

*Android emulator, the guarded demo server: a wrong token is refused with a message under the field. The right token opens the workflow list, and after a force stop the app reopens on the list because the token is read back from secure storage.*

An unauthorized reply sends the user back to the sign-in screen and is never retried. A read that dropped is retried once, and a mutation is sent once, so a double tap on "Start a run" cannot start two runs from a retry.

Two Maestro flows in `mobile/.maestro` drive the app on the emulator. One enters a wrong sign-in value and expects the error line and no workflow list. The other signs in with the demo value, opens a workflow, taps "Start a run" once, signs out and expects the sign-in screen. Both passed against the guarded demo server in Expo Go (output in `mobile/docs/test-runs/maestro-run.txt`); the flows are not in CI because they need an emulator.

The same two sign-in checks also run under Detox (`mobile/e2e/sign-in.test.js`, `npm run test:e2e`) against a debug build installed on the emulator, with a small Expo config plugin in `mobile/plugins/withDetox.js` adding the Detox test runner to the generated Android project. The wrong sign-in value shows the error line, and the right one opens the workflow list and signs out again; both passed (output in `mobile/docs/test-runs/detox-run.txt`). Detox is not in CI either, for the same reason.

The code is in `mobile/src` (a typed fetch client with the token, timeout and retry rule, the progress helpers) and `mobile/app` (three screens). `cd mobile && npm test` runs 27 tests of the helpers and of the client against a stand-in `fetch`, and `npm run typecheck` runs `tsc` in strict mode; both run in CI in a `mobile` job. In `backend/`, `npm run test:graphql-auth` runs 7 checks of the token guard over real HTTP. I broke six lines one at a time (the header, the 401 mapping, the two retry rules, the server's token check and its length compare) and each run failed; that was by hand and the output is not saved. Limits: it runs in Expo Go on an emulator only, there is no store build and no iOS build (no Mac here), the server address comes from `EXPO_PUBLIC_GRAPHQL_URL` (an emulator reaches the laptop through `adb reverse tcp:4000 tcp:4000`), the sign-in is one shared bearer token with no user accounts and no refresh, only the demo server reads it (`main.ts` does not), and there are no push notifications.

### Reported problems, regression tests and emulator runs

Each bug found in the phone client is written up in [mobile/docs/bugs](mobile/docs/bugs) with its cause, a regression test that failed first and the fix that turned it green. Bug [002](mobile/docs/bugs/002-lost-start-answer.md): when the answer to "Start a run" was lost on a weak connection, the screen showed a timeout above a run that had already started and left the button live, so the next tap started a second run. The fix reads the run list once after a lost answer and says the run did start. Three of the six checks in `mobile/tests/lost-start.test.ts` failed on the commit before the fix, and `npm test` passes 27 of 27 after it. I ran the same tap on an Android emulator through a proxy that holds the answer back for 12 seconds, and the screenshots before the fix and after it are in [mobile/docs/test-runs](mobile/docs/test-runs) ([before](mobile/docs/test-runs/002-before.png), [after](mobile/docs/test-runs/002-after.png), [run note](mobile/docs/test-runs/002-run-note.txt)). Bug [001](mobile/docs/bugs/001-stalled-answer-body.md) (an answer body cut off by the timer, or not JSON, surfaced as a raw `AbortError` or `SyntaxError`) is fixed the same way and covered by `mobile/tests/body-timeout.test.ts`; it does not show on React Native's own `fetch`, so its proof is the unit test.

## iOS client (SwiftUI)

`ios/` is a Swift and SwiftUI client for the same GraphQL API. It lists the workflows with each one's last run and a progress bar, and starts a run. The typed client in `ios/Sources/AutoFlowKit` has XCTest cases against a stubbed transport. The `iOS client` workflow runs those tests on a macOS runner, builds the app, starts it on an iPhone simulator against the demo server and saves the screenshot below.

<img src="ios/docs/workflows.png" alt="The workflow list on an iPhone simulator, the first workflow showing a completed run of 3 of 3 steps" width="300">

## Error monitoring (Sentry)

Both the API and the phone client report unexpected errors to Sentry, one project each, and send nothing unless a DSN is set. The API reports every 5xx and every resolver bug, and leaves out the client mistakes it answers as user errors (`npm run test:sentry`, 8 checks). Its release is named after the commit and its source maps are uploaded with `npm run sentry:release`, so a frame in Sentry reads as the TypeScript file and line. A deliberate error sent from the API with `npm run sentry:check` arrived in the real project with its release and its stack resolved to `src/monitoring/check.ts`, and the phone client sent the same kind of check event from an Android emulator. The event ids, the phone client's rule for what counts as worth reporting and what is not covered are in [docs/monitoring.md](docs/monitoring.md).

## Hosted demo server (Railway)

The in-memory GraphQL demo server runs on a free Railway plan from `backend/Dockerfile.demo`, with a health check on `/health`. `GET /health` answers 200, and a run started through the live URL went from QUEUED to COMPLETED.

`/graphql` needs a bearer token and refuses a call without one. The server sleeps when idle on the free plan and holds its runs in memory. Details and the two crashed first deploys are in [docs/railway.md](docs/railway.md).

## Run it

```bash
docker compose up -d redis
# a local Supabase stack, then the migration backend/migrations/001_initial_schema.sql (see docs/LOCAL_SETUP.md)
cd backend && npm install && npx playwright-core install chromium && cp .env.example .env && npm run dev
cd ../frontend && npm install && cp .env.example .env.local && npm run dev
```

Open http://localhost:3000 and sign up (a local Supabase has email confirmation off). The Supabase steps, env values and a sample workflow are in [docs/LOCAL_SETUP.md](docs/LOCAL_SETUP.md). More: [API](docs/API.md), [user guide](docs/USER_GUIDE.md), [deployment](docs/DEPLOYMENT.md), [troubleshooting](docs/TROUBLESHOOTING.md).

## Tests

CI runs `npm ci` and `npm run build` for the backend and the frontend, plus `npm run test:pipelines`. A fourth job, `aws-emulator`, starts moto, applies the Terraform in `deploy/aws` to it, runs the archive tests and destroys it again. The 46 scripts in `backend/tests/` run with `tsx` (such as `npm run test:queue`), print their results, and most run against a local Supabase and Redis. The frontend is checked with `npm run lint`, `npx tsc --noEmit` and `npm test`, which runs component tests with Vitest and React Testing Library (the signed out redirect, the loading, empty, error and delete states of the run list, and the form editor's step rules). Those tests turned up a failed load that read as "No executions found" and a fill step that passed with no value; both are fixed.

- A white box read of the engine found that a navigate, download or `execute_js` step could reach internal addresses (SSRF). `npm run test:ssrf` runs the real engine in Chromium against an internal and a public loopback server: it read the internal secret before the fix and does not after, a separate workflow (`ssrf.yml`) runs it on every change to the engine, and `npm run test:ssrf-mutants` breaks the policy 23 ways. [Audit](docs/ssrf-audit.md), [before](docs/test-runs/2026-12-19-ssrf-before-fix.txt), [after](docs/test-runs/2026-12-19-ssrf-after-fix.txt).
- A GitHub Copilot CLI review found `0` and `false` read as empty in `conditionEvaluator.ts`. [Fix and run](docs/test-runs/2026-11-27-copilot-cli-review.txt).

## Personal data (GDPR) notes

| Right | How it is handled | Test that proves it |
| --- | --- | --- |
| Access and portability (Articles 15, 20) | `export-my-data` Edge Function: one JSON download, filtered by row level security | `backend/tests/test-gdpr.ts` Part A: A's export holds A's rows and none of B's. Part B: the service role client swapped in turns it red |
| Erasure (Article 17) | `delete-my-account`: the user comes from the token, with a typed confirmation; files, the auth user and cascaded rows go, Auth's event log is scrubbed, an audit row holds no personal data | Part D: a user who names B erases only themselves; after A is erased no table holds A's id or email |
| Storage limitation (Article 5(1)(e)) | `purge_old_execution_logs(90)`, run daily by pg_cron | Part C: backdated rows are removed or kept as the cutoff says |

This project supports a controller's obligations. It is not a certification of compliance, and the legal texts (privacy policy, terms, cookie consent) must be written and approved by a lawyer. Run on a local stack only; no frontend page calls the functions yet. [Details](docs/ci-and-deploy-details.md#personal-data-gdpr-handling).

## CI and deploy targets

Each target below ships as a config file and was run against the thing named beside it. The captured output of every run is in [docs/test-runs](docs/test-runs).

| Target | Files | Run against | Result |
| --- | --- | --- | --- |
| GitHub Actions | `.github/workflows/ci.yml` | GitHub Actions on every push | backend, frontend, pipelines and aws-emulator jobs |
| GitLab CI | `.gitlab-ci.yml` | `gitlab-ci-local` 4.77.0 with the Docker executor and the `node:22` image | all three jobs passed in 37 s, [output](docs/test-runs/2026-10-30-gitlab-ci-local.txt) |
| Azure Pipelines | `azure-pipelines.yml` | the official Azure Pipelines JSON schema (v1.261.1, kept in `scripts/schemas`) checked with ajv | schema check passed, [output](docs/test-runs/2026-10-30-pipeline-parity-and-azure-schema.txt) |
| Netlify | `netlify.toml` | `npx netlify-cli build --offline` (netlify-cli 27.16.1) on this machine | the Next.js build and the server handler packaging completed, [output](docs/test-runs/2026-10-30-netlify-build.txt) |
| Google Cloud Run | `backend/Dockerfile`, `deploy/cloudrun/service.yaml` | `docker build` and `docker run` of the image as a local container next to a Redis container | `GET /health` answered 200 on port 8080, image 483 MB, runs as the `node` user, [output](docs/test-runs/2026-10-30-cloud-run-container.txt) |
| AWS S3 | `deploy/aws/` (Terraform), `backend/src/config/archiveTarget.ts` | `terraform apply` and `terraform destroy` against a local AWS emulator (moto 5.2.5, AWS provider 6.71.0), then the backend archive code and `ArchivalService` signed in as the IAM user Terraform created, with moto's IAM checks on | 34 emulator checks, 30 provider switch checks and 19 Terraform plan checks passed, 20 of 20 deliberately broken rules were caught, the bucket answered 404 after destroy, [output](docs/test-runs/2026-10-31-aws-s3-moto-terraform.txt) |
| AWS S3 (AWS account) | `deploy/aws/` (Terraform) | `terraform apply` and `terraform destroy` against an AWS account in ap-southeast-2 (AWS provider 6.71.0), then signed requests as the IAM user Terraform created | 9 resources created, the bucket's settings read back from AWS, the user wrote and read under `executions/` and got 403 for another prefix, the bucket settings and an unprefixed list, then 9 destroyed and the bucket answered 404, [output](docs/test-runs/2026-10-31-aws-s3-real-account.txt) |
| AWS EKS | `deploy/eks/` (Terraform) | `terraform validate`, an offline `terraform plan` with dummy credentials (AWS provider 6.72.0), then applied for real on my own AWS account and destroyed | the VPC, an EKS cluster and a two node managed node group came up and ran (nodes Ready, coredns, kube-proxy and the CNI running), 26 resources destroyed and read back gone; the IAM OIDC provider and IRSA role were blocked by an organization policy on that account; 29 resources planned, 89 deploy file checks passed, 13 of 13 deliberate breaks caught, [plan output](docs/test-runs/2026-11-07-eks-terraform-and-helm.txt), [apply output](docs/test-runs/2026-11-07-eks-apply.txt) |
| AWS Lambda, API Gateway and EC2 | `deploy/aws-compute/` (Terraform), `serverless/orders/lambda_api.py`, `deploy/aws-compute/proof.py` | `terraform validate`, a plan checked by tfgraph, then applied for real on my own AWS account (ap-southeast-2, AWS provider 6.74.0), called, read back and destroyed in the same session | a Python Lambda function (the strangler router, reading a DynamoDB table) behind an API Gateway HTTP API answered 6 curl calls (200, 404 and 400 as expected, 4.29 s on the cold start and 31 ms of function time warm), CloudWatch Logs and metrics read back (6 invocations, 0 errors), and a t3.micro instance in a security group with one port open to one address served a health route and ignored port 22; 21 resources created in 43 seconds and 21 destroyed, the account read back with nothing left; one region, no load, no custom domain, no HTTPS on the instance, [notes and the Not tested list](docs/aws-lambda-ec2.md), [output](docs/test-runs/2026-12-01-aws-lambda-ec2-apply.txt) |
| Kubernetes (Helm) | `deploy/helm/autoflow-pro/` | `helm lint --strict`, `helm template`, `kubeconform` against Kubernetes 1.34, then a Helm install on a local kind cluster (Kubernetes 1.37) with the real backend image | 9 of 9 objects valid, API and worker pods Ready, [kind run](docs/test-runs/2026-11-07-kind-cluster.txt) |
| Multi-account AWS Terraform | `deploy/aws-accounts/` (bootstrap, stack, modules, drills, `.gitlab-ci.yml`) | one stack for three made up AWS accounts (dev, prod, shared) with a state object each in a versioned S3 bucket, against a local moto emulator and never AWS | format, validate, plan, apply and a no drift plan in each account; each account saw only its own bucket; a damaged state file restored from an earlier S3 object version; a hand made bucket adopted with `import` blocks; an ECS Fargate service updated and rebuilt alone with `-replace`; a read only audit role gated on MFA and an ECS execution role limited to its own log group; IAM Identity Center permission sets and group assignments planned for the shared account; a cost check that found an unattached volume, an idle Elastic IP and a log group with no expiry; everything destroyed and each account read back empty, [output](docs/test-runs/2026-12-12-multi-account-terraform.txt) |
| PostgreSQL backup and point-in-time recovery | `deploy/ops-lab/postgres-recovery/` | PostgreSQL 17 in Docker with WAL archiving and a 200,000 row table; not a managed service | a logical dump restored into a new server matched the primary row for row; a base backup plus the WAL archive restored to just before a bad `DELETE` (205,000 rows, same checksum as the primary at that moment); a control restore aimed after the `DELETE` replayed it; a slow query went from 14.8 ms to 1.3 ms with an index, [output](docs/test-runs/2026-12-12-postgres-recovery-drill.txt) |
| OpenVPN site to cloud | `deploy/ops-lab/openvpn-lab/` | OpenVPN 2.6 in Docker, a site container, a server container and an app container on two networks | a missing return route found with `tcpdump` and `ip route get` and fixed; a client from another CA and a revoked certificate refused; the tunnel stayed up with 80 ms delay and 2 percent loss and reconnected by itself after an outage longer than the keepalive; a 3 MB download that stalled on a path with a smaller MTU worked after `mssfix`, [output](docs/test-runs/2026-12-12-openvpn-lab.txt) |
| Jenkins | `deploy/ops-lab/jenkins/` (`Jenkinsfile`, `Jenkinsfile.scripted`) | a Jenkins controller and an inbound agent with Terraform 1.13.5, in Docker, driven through the REST API | a declarative pipeline with a parameter and parallel validate stages passed for dev and prod and failed on a badly formatted file; a scripted Groovy pipeline with three parallel branches built from a map passed, then failed when the dev file pointed at the wrong account, [output](docs/test-runs/2026-12-12-jenkins-lab.txt) |
| Trivy cloud security scan | `deploy/aws-accounts/scan.sh`, `.trivyignore.yaml` | Trivy 0.58.1 from its Docker image over the Terraform and two container image tags | 5 findings across 3 rules, each accepted with a written reason and an end date, then the gate passes; a copy with key rotation off and a public bucket policy allowed fails it (exit 1); `nginx:1.27.0-alpine` has 20 fixable high or critical CVEs and `nginx:stable-alpine` has 3, [output](docs/test-runs/2026-12-12-trivy-scan.txt) |
| RabbitMQ | `backend/src/messaging/` | a real RabbitMQ 3.13.7 and Redis 7 in Docker | 41 logic checks and 38 broker checks passed, 4 of 4 deliberate breaks caught, [output](docs/test-runs/2026-11-07-rabbitmq-consumer.txt) |
| Athena | `backend/src/athena/`, `deploy/athena/` (Terraform) | the real AWS SDK against a stand-in Athena API written from the API reference, then `terraform validate` and an offline `terraform plan` with dummy credentials, never applied | 37 checks against the stand-in, 45 logic and property checks over 3000 seeded worlds, 12 resources planned, 33 plan rules, 52 of 52 deliberate breaks caught, [output](docs/test-runs/2026-11-07-athena-client.txt) |
| Telemetry | `backend/src/telemetry/`, `deploy/athena/telemetry.tf` (Terraform) | generated solar telemetry on a local filesystem and a real RabbitMQ 3.13.7 broker in Docker; the Athena Terraform validated and planned offline with dummy credentials | 160 logic and property checks over 400 seeded worlds, 21 end to end, 48 Terraform plan and 22 broker checks passed, 101 of 101 deliberate breaks caught, 1,023,000 readings through ingest and rollup in 1.25 s (821,245 per second), [output](docs/test-runs/2026-11-07-telemetry-tests.txt), [load run](docs/test-runs/2026-11-07-telemetry-load.txt) |
| Temporal | `backend/src/temporal/` | the SDK's time-skipping test server, then a real local `temporal server start-dev` with a real worker; not Temporal Cloud, no cluster; the step executor is a dry run | `npm run test:temporal` 31 checks, `npm run test:temporal-e2e` 12 checks, 19 of 19 deliberate breaks caught on the test server and 6 of 6 on the dev server, [output](docs/test-runs/2026-11-07-temporal-tests.txt), [breaks](docs/test-runs/2026-11-07-services-mutation-check.txt) |
| GraphQL | `backend/src/graphql/` | the real Yoga on Fastify server over HTTP with an in-memory run store, and driving a real worker on the Temporal dev server; no authentication | `npm run test:graphql` 42 checks, `npm run test:graphql-temporal` 9 checks, 29 of 29 deliberate breaks caught, [output](docs/test-runs/2026-11-07-graphql-tests.txt) |
| Rust CLI | `cli/` | `cargo test` against a mock GraphQL server, then the binary against the local GraphQL and Temporal servers | fmt and `clippy -D warnings` clean, 14 unit and 17 mock server tests passed, 9 of 9 deliberate breaks caught, [tests](docs/test-runs/2026-11-07-rust-cli.txt), [real run](docs/test-runs/2026-11-07-rust-cli-against-graphql.txt) |
| Railway | `backend/Dockerfile.demo`, `backend/railway.json` | a free Railway plan with no card, `railway up` from `backend/` | the first two deploys crashed (the wrong image, and a logger that required Supabase settings), the third answered `GET /health` with 200, listed the four workflows with the token and refused without it, and finished a started run in under 9 seconds, [notes](docs/railway.md) |
| Sentry | `backend/src/monitoring/`, `mobile/src/monitoring.ts`, `backend/scripts/sentry-release.mjs`, `mobile/scripts/sentry-sourcemaps.mjs` | a free Sentry account, one project for the API and one for the phone client, on the EU region | the API's deliberate error arrived with its release and a stack resolved to the TypeScript source, the phone client's check event arrived from an emulator, 93 API files and 1 phone bundle uploaded with source maps, [notes and event ids](docs/monitoring.md) |
| Nixpacks | `backend/nixpacks.toml`, `scripts/nixpacks-*.sh` | `nixpacks build` 1.41.0 on this machine, not Railway | with no config it chose Node 18 and the container crashed at start; with Node 22 pinned `GET /health` answered 200, [output](docs/test-runs/2026-11-07-nixpacks-build.txt) |
| AWS serverless order pipeline | `serverless/` (Python), `.github/workflows/serverless.yml` | moto inside pytest, then the whole stack (`deploy/aws-orders/`) applied to LocalStack, driven and destroyed; the strangler router was also deployed to real Lambda (row above), the rest has not been; payment, carrier and Bedrock are stand-ins | SQS with a dead-letter queue, DynamoDB conditional writes, a Step Functions saga and a Bedrock Converse client (details in [docs](docs/ci-and-deploy-details.md#tfgraph-and-the-serverless-order-pipeline)); about 480 tests and 50 of 50 deliberate breaks caught, [output](docs/test-runs/2026-11-17-serverless-order-pipeline.txt), [stack run](docs/test-runs/2026-12-30-aws-orders-localstack.txt) |
| Supabase Edge Function | `supabase/functions/execution-summary/`, `backend/tests/test-edge-function.ts` | a local Supabase stack (CLI 3.4.0, edge runtime on Deno 2.1.4) with two users signed in through Supabase Auth; not a hosted project | 38 checks passed, including a deliberate break (the service role client swapped in) that leaked and was caught, [output](docs/test-runs/2026-11-27-supabase-edge-function.txt), [notes](docs/ci-and-deploy-details.md#supabase-edge-function) |
| Anti-blocking (fingerprint, proxy rotation, detection audit) | `backend/src/antibot/`, `backend/tests/antibot-audit.ts`, `backend/src/services/AutomationEngine.ts` | the old launch and the new profile on one Chromium read by a detection probe and bot.sannysoft.com, and three local Tor clients as three SOCKS5 proxies; the scope is the checks those pages use, and CAPTCHA handling is outside it | the old launch failed 3 of 14 signals and 6 bot-test checks, the new profile 0 of 14 and 0 of 31; three worker executions left from three different Tor addresses; 58 of 58 deliberate breaks caught, [audit](docs/test-runs/2026-12-05-antibot-audit.txt), [notes](docs/antibot.md) |
| GDPR data subject requests | `supabase/functions/export-my-data/`, `supabase/functions/delete-my-account/`, `backend/tests/test-gdpr.ts` | the same local Supabase stack with three signed in users; not a hosted project | 75 checks passed, including a deliberate break (the service role client swapped in) that leaked B's rows into A's export and was caught, [output](docs/test-runs/2026-11-27-gdpr-data-subject-requests.txt) |
| Lease queue with fencing tokens (Go) | `leasequeue/`, `.github/workflows/leasequeue.yml` | an in-memory store with a fake clock, and a Postgres 17.12 store in Docker, on one machine; one Postgres as the store, a single database queue rather than a consensus system | 16 test functions with no database and 7 Postgres tests, a seeded simulation of 200 worlds, `go test -race` clean, 26 of 26 deliberate breaks caught; a stale worker is refused by the queue and by a fenced resource, and a control resource with no check lets the stale write win, [notes and limits](docs/lease-queue.md), [output](docs/test-runs/2026-12-06-leasequeue-mutation.txt) |
| AWS CDK (TypeScript) | `deploy/cdk/`, `.github/workflows/fintech-proofs.yml` | `cdk synth` with aws-cdk-lib 2.278 and assertion tests on the synthesized template (`Template.fromStack`, vitest); never deployed to an account | ECS Fargate behind an application load balancer, encrypted RDS PostgreSQL 16, S3 behind CloudFront with a WAF, KMS, and an EventBridge schedule that starts a Step Functions workflow; 19 tests, 29 of 29 deliberate breaks caught, [output](docs/test-runs/2026-12-11-cdk-stack.txt) |
| Clerk session tokens and Svix webhooks | `backend/src/auth/`, `backend/tests/test-clerk-auth.ts` | `jose` verifying RS256 tokens that I minted against a JWKS I served myself, and Svix signatures built from the documented scheme; no Clerk account | 75 checks including a 432-world grid of token and header faults, 29 of 29 deliberate breaks caught, [output](docs/test-runs/2026-12-11-clerk-auth-tests.txt) |
| Open banking (Plaid-style connector) | `backend/src/banking/`, `backend/tests/test-banking.ts` | a stand-in Plaid server on loopback, written from Plaid's public documentation; no Plaid account | link token, public token exchange, the `/transactions/sync` cursor loop (written once after the last page, restarted from the first cursor on a mutation error) and webhook verification with an ES256 JWT, a five minute age limit and a body hash; 50 checks including a 64-world grid of webhook faults, 34 of 34 deliberate breaks caught, [output](docs/test-runs/2026-12-11-banking-mutation.txt) |
| Embeddable view (iframe, postMessage, web component, signed-token sign-on) | `backend/src/embed/`, `backend/tests/test-embed.ts` | real Chromium with the partner page, this API and an attacker page on three origins on loopback, plus axe-core for WCAG 2.1 A and AA | single use partner tokens bound to the partner's origin, a frame that only a listed origin can embed, a Shadow DOM component, and an SDK that checks the sender window and origin; 59 checks including a 128-world grid of token faults, 32 of 32 deliberate breaks caught, [output](docs/test-runs/2026-12-11-embed-mutation.txt), [OWASP ASVS self-check](docs/asvs-self-check.md) |

The four rows above are one cash-flow style fintech slice: an AWS CDK stack in TypeScript, Clerk and Svix verification with `jose`, a Plaid-style open banking connector and an embeddable view. The open banking connector writes each transaction sync update once after the last page and restarts the whole loop from its first cursor when the provider reports a change during paging, and it checks webhooks as ES256 JWTs with a five minute age limit and a hash of the exact body. The embed is an iframe that talks to the partner page by postMessage and accepts messages only from the right window and origin, a web component with its own shadow root, and single sign-on with a signed JWT that works once and only from the partner's origin. Every vendor call in them ran against a stand-in server written from the vendor's documentation.

The archive target is one setting, `ARCHIVE_PROVIDER`, and it defaults to R2 so nothing existing changes. Notes on the S3 and EKS Terraform, Athena, telemetry, Temporal, GraphQL, the Rust CLI, RabbitMQ and Cloud Run are in [docs/ci-and-deploy-details.md](docs/ci-and-deploy-details.md).

The tfgraph plan checker and the order pipeline are described in [docs](docs/ci-and-deploy-details.md#tfgraph-and-the-serverless-order-pipeline).

The lease queue in [`leasequeue/`](leasequeue/README.md) is a small Go work queue where a worker holds a job through a lease, and a worker that wakes up after another worker took the job is refused by the queue and by a resource that checks the fence. It has an in-memory store and a Postgres store, a seeded simulation, and a mutation pass; the limits are in [docs/lease-queue.md](docs/lease-queue.md).

The machine a worker would run on at a customer's site is in [`node-lab/`](node-lab/README.md): an Ubuntu image with systemd as PID 1 that runs Xvfb, one persistent headed Chromium, a Node agent that attaches over the Chrome DevTools Protocol (CDP) and keeps its jobs in a PGlite ledger, libvirt with QEMU guests and key only SSH, with a note on the Tailscale link between my own two PCs in [`node-lab/docs/remote-access.md`](node-lab/docs/remote-access.md). `node scripts/verify_node.mjs` boots it and kills the browser and the agent mid job; the saved run is in [`node-lab/docs/test-runs/`](node-lab/docs/test-runs).

## Next steps

- The API rate limit is 100 requests per 15 minutes per client, counted in the backend process. A shared store for the counter is next.
- The usage view shows per-user quota rows (10 workflows, 50 executions a month). Enforcing them is next.
- The data model is per-user rows with RLS. Organizations and workspaces are next.
- The tests are scripts today. A test framework that CI runs is next.

## Stack

Next.js 16, React 19, TypeScript, Tailwind CSS 4, React Flow, Recharts, React Native with Expo (the phone client), Fastify 5, Playwright, BullMQ, Socket.IO, Supabase (Postgres, Auth, Row Level Security, Edge Functions in Deno and pg_cron) and Redis. Storage and messaging add Cloudflare R2, AWS S3 and RabbitMQ. Infrastructure is Terraform, Kubernetes (EKS), Helm, Traefik, Amazon Athena and Glue. The rest is Temporal, GraphQL (Yoga, zod, DataLoader), Rust (clap, reqwest, tokio), Go (the tfgraph plan checker), Nixpacks, Sentry (the API and the phone client, with release and source map upload), Railway (the hosted demo server), the node lab (systemd, Xvfb, libvirt, QEMU, PGlite) and Python (the serverless order pipeline: SQS, DynamoDB, Step Functions, Lambda handlers, SNS, EventBridge and Bedrock, tested with moto and pytest, and deployed to LocalStack). When hosted it ran on free tiers (Vercel, Render, Supabase, Upstash).

## License

MIT, see [LICENSE](LICENSE). By Daniel Alexis Cruz, [dacruz.vercel.app](https://dacruz.vercel.app).
