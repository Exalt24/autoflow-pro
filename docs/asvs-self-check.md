# OWASP ASVS self-check for the sign-in, embed and banking modules

A reading of three modules against the chapters of the OWASP Application Security Verification Standard (version 4.0.3) that apply to them: `backend/src/auth/` (Clerk session tokens and Svix webhooks), `backend/src/embed/` (the iframe, the web component and the signed-token sign-in) and `backend/src/banking/` (a Plaid-style connector). It is my own check of my own code, written to find gaps. It is not an audit and not a certification, and no external tester has seen it. Every row names the test that fails when the control is removed, and the deliberate-break run that proves it does.

Where an item number is given it is the ASVS 4.0.3 item; where I am not sure of the number the row names the chapter only.

| Chapter and item | Control | Where | Test that goes red without it |
| --- | --- | --- | --- |
| V3.5.3 stateless tokens are signed and checked against tampering, replay, null cipher and key substitution | Partner token accepts HS256 only, so `alg: none` and a different HMAC size are refused; `kid` picks the partner's own key and the issuer must equal it; a token id is single use | `embed/embedAuth.ts` | `tests/test-embed.ts` A5 to A16 and A28, the seven-fault grid B1 |
| V3.5.3 the same for Clerk session JWTs | RS256 only, issuer, `azp`, `exp`, `nbf` and required claims checked after the JWKS signature | `auth/clerk.ts` | `tests/test-clerk-auth.ts` |
| V3 session lifetime | Embed session lives 15 minutes and is bound to the partner and the workflow; a session from before a partner was removed stops working | `embed/embedAuth.ts` | `test-embed.ts` C1 to C4 |
| V4.2.1 insecure direct object reference | The workflow id comes from the signed session only; a `workflow` or `workflowId` in the query changes nothing | `embed/embedRoutes.ts` | `test-embed.ts` A3 |
| V4 access control, plan entitlements | `requireFeature` checks the plan claim on the server | `auth/clerkFastify.ts` | `test-clerk-auth.ts` |
| V14.4.7 content cannot be embedded by default | The frame page sends `Content-Security-Policy: frame-ancestors` listing the partner's exact origins and nothing else; the browser refuses a page of another origin | `embed/embedRoutes.ts` | `test-embed.ts` A24 and D7 (Chromium, three origins) |
| V14 CORS and origin | Exact `Access-Control-Allow-Origin`, never a star; a preflight from an unlisted origin is refused; a token or a session presented from an unlisted origin is refused | `embed/embedRoutes.ts` | `test-embed.ts` A18 to A23 and D8 |
| V5.3 output encoding | The web component sets text with `textContent`; a workflow name containing HTML is drawn as text | `embed/public/widget.js` | `test-embed.ts` D13 |
| V14 message origin (postMessage) | The frame accepts a message only from `window.parent` and an allowed origin; the SDK accepts one only from its own iframe's window and the frame's origin, and addresses replies to that exact origin | `embed/public/frame.js`, `sdk.js` | `test-embed.ts` D9, D9c, D10, D10b |
| V13 API: input size | A token over 4 KB, a missing token and a malformed one are refused before any key is touched | `embed/embedRoutes.ts` | `test-embed.ts` A17b |
| V13 webhooks: authenticity and freshness | Svix signature over the exact body with a tolerance window; the Plaid webhook is an ES256 JWT with the key fetched by `kid`, a five minute age limit and a SHA-256 of the exact body compared in constant time | `auth/svix.ts`, `banking/plaid.ts` | `test-clerk-auth.ts`, `test-banking.ts` C1 to C20 (a 64-world grid) |
| V6 secrets in errors and logs | No error text from the Plaid client carries the URL, a request body or the secret | `banking/plaid.ts` | `test-banking.ts` A4, A6 |
| V8 data protection at rest | The CDK stack encrypts RDS and the S3 buckets with KMS or SSE-S3, blocks public access and forces TLS on the bucket | `deploy/cdk/lib/autoflow-stack.ts` | `deploy/cdk/test/autoflow-stack.test.ts`, `test/mutants.mjs` |
| V4 row level security | Postgres row level security on the application tables, with a deliberate break (the service role client swapped in) that leaks and is caught | `supabase/`, `backend/tests/test-gdpr.ts` | `test-gdpr.ts` Part B |
| V11 business logic: no double apply | A sync update is written once, after the last page; a failure on page two leaves the ledger and the cursor as they were | `banking/plaid.ts` | `test-banking.ts` B8 to B11 |

## Not covered

- No external penetration test, no static analysis run against the ASVS list, and no review of the Clerk or Plaid side: both vendors are stood in by servers I wrote from their public documentation.
- Rate limiting of the embed session route, CSRF for a cookie flow (the embed uses bearer tokens in memory, no cookie), and key rotation for the partner secrets are not built.
- TLS termination is the load balancer's job in the CDK stack and is only checked as configuration.
