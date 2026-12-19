# Audit: server side request forgery in the workflow engine

A white box read of `backend/src/services/AutomationEngine.ts`, found while checking what a workflow author can make the worker's browser do. This is a self audit of my own code in a repository I own. It is not a CVE, a bug bounty report or a client engagement.

## The finding

A workflow is data written by a user. Its `navigate` step and its `download_file` step take a URL, and `execute_js` runs a script in the page. The worker that runs them is a Chromium inside our network, so a workflow could make it request anything the worker can reach: the cloud metadata address (`169.254.169.254`), Redis or an admin page on a private address, or a file on the worker's disk through a `file:` URL. An `extract` step then returns the page text into the run's stored output, so the response comes back to the author. Nothing checked the scheme, the host or the address, and a search of `backend/src` for private ranges, loopback and allow lists found nothing.

## Proof of concept

`backend/tests/test-ssrf.ts` runs the real engine in real Chromium against two loopback servers. The "internal" server stands for a service only the worker can reach and holds a secret. The "front" server stands for a public site the workflow is meant to use. Run against the engine at commit `c63e1fc` it failed these ways ([output](test-runs/2026-12-19-ssrf-before-fix.txt)):

| Route | What happened before the fix |
| --- | --- |
| `navigate` to the internal address | the secret came back in the extracted data |
| `navigate` to a page that answers 302 to the internal address | the secret came back |
| an allowed page whose script calls `fetch` on the internal address | the secret came back |
| `execute_js` calling `fetch` on the internal address | the request was sent |
| `navigate` to a `file:` URL | the contents of a file on the worker's disk came back |
| `download_file` with a `url` | the request was sent |

A second defect turned up on the way: a `download_file` step with `waitForDownload: false` left a promise nobody read, and when the browser closed it rejected and ended the whole worker process.

## The fix

`backend/src/security/urlPolicy.ts`, wired into the engine:

- Only `http` and `https` are allowed, plus `data:` pages, which make no request themselves. `file:`, `ftp:`, `javascript:`, `blob:` and the rest are refused.
- The host is resolved and every address it returns is checked against the loopback, private, link local (the metadata address), carrier grade NAT, multicast, reserved and documentation ranges, and the IPv6 equivalents including unique local, link local and IPv4 mapped forms. A name with one public and one private record is refused. The URL parser already turns `2130706433`, `0x7f.1` and `0177.0.0.1` into `127.0.0.1` before the check.
- `ALLOW_PRIVATE_NAVIGATION` is a comma list of `host` or `host:port` entries that may be reached although they are not public. Unset, nothing private is reachable. The test uses it for the one "front" server.
- Every request the page makes goes through the policy, not only the first URL: a context route covers sub requests and `fetch`, and a WebSocket route covers sockets. The route makes the request itself with redirects off and judges the `Location` header before the browser may follow it, because Playwright does not call a route again for a redirect the browser follows on its own (the first version of the fix missed exactly this and the redirect case stayed red).
- The `navigate` and `download_file` steps check the URL before they start, which also covers `file:`, a scheme the route never sees.

## Checks

- `npm run test:url-policy`: 60 checks on the policy alone with a fake resolver (every notation of an internal address, IPv6 forms, userinfo tricks, schemes, the allow list, the cache).
- `npm run test:ssrf`: 20 checks through the engine in Chromium, including positive controls (an allowed page loads, a redirect between allowed addresses is followed). [Output](test-runs/2026-12-19-ssrf-after-fix.txt).
- `npm run test:ssrf-mutants`: 23 deliberate breaks of the policy, the guard and the engine wiring, 23 caught. Two survived the first run (a `file:` scheme allowed with an empty host, and the WebSocket guard) because the tests could not tell; both got a test, and both are caught now.
- CI: `.github/workflows/ssrf.yml`, one Linux job on pushes and pull requests that touch these files.

## Limits

- DNS rebinding: the policy resolves a name, and the browser resolves it again when it connects. A short cache narrows the window and does not close it. A fix at the network level (an egress proxy that checks the address at connect time, or a network policy that denies the private ranges to the worker) is the next step.
- The route makes page requests from Node, not from Chromium's network stack, so while the policy is active those requests are HTTP/1.1 and carry Node's TLS handshake. The proxy setting is honored (`route.fetch` went through a launch time proxy in a probe). Sites that fingerprint the TLS handshake would see a difference.
- A remote browser reached over `BROWSER_WS_URL` is covered by the same context route. A service the remote browser itself can reach but the worker cannot is outside this policy.
- Only the engine's own browser is covered. The API server's other outgoing calls were not part of this audit.
