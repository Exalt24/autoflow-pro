# Browser fingerprint, proxy rotation and detection audit

The worker used to launch Chromium with a hard-coded Chrome 120 user agent on the default headless shell. A site reading the page could tell that browser from a person's with three checks: the user agent said Chrome 120 while the build was newer, the page had no plugins and no `window.chrome`. This module replaces that launch and adds a rotating proxy pool, and it ships with a tool that reads the same signals a detection script reads, so the claim is measured.

## What is in `backend/src/antibot/`

| File | What it does |
| --- | --- |
| `fingerprintProfile.ts` | Builds one coherent profile per session: the user agent comes from the real Chromium build and the host operating system, and the locale, timezone, Accept-Language and viewport come from a region table (us-east, us-west, uk, de, ch, ph). It never claims an operating system the machine is not. `launchOptionsFor` launches the full Chromium in its new headless mode instead of the headless shell. |
| `proxyPool.ts` | A sticky, round robin pool: one proxy per execution, a failed proxy cools down, a proxy that fails several times in a row is dropped, and when none is left it raises `NoProxyAvailable`; it never falls back to a direct connection. Chromium ignores SOCKS5 credentials, so that combination is refused. |
| `detectionProbe.ts` | Reads 13 pass or fail signals from a page (`navigator.webdriver`, the headless user agent, the user agent against the real build, platform against user agent, `userAgentData` brands, languages, locale, plugins, `window.chrome`, the notification permission mismatch, window and screen sizes, cores, timezone) and reports the WebGL renderer as information only. |

`AutomationEngine` reads an optional `PROXY_LIST` (comma separated `http`, `https` or `socks5` URLs) and an optional `BROWSER_REGION`. With neither set the worker still gets the coherent profile and no proxy.

## Measured before and after

`npx tsx tests/antibot-audit.ts --external` launches the old settings and the current profile on the same Chromium (156) and reads the signals, then loads the public bot-test page bot.sannysoft.com. Saved run: [2026-12-05-antibot-audit.txt](test-runs/2026-12-05-antibot-audit.txt).

| Launch | Signals failed | bot.sannysoft.com |
| --- | --- | --- |
| Before (Chrome 120 user agent, headless shell) | 3 of 14: user agent 120 against the real 156, 0 plugins, no `window.chrome` | 24 passed, 6 failed |
| After (this module) | 0 of 14 | 31 passed, 0 failed |

## Tests

| Script | Run against | Result |
| --- | --- | --- |
| `npm run test:antibot` | no browser: signal judging, 400 seeded profiles, proxy parsing, and a property test over 3000 seeded pool worlds of 300 steps against a model | 2072 checks passed, [output](test-runs/2026-12-05-antibot-offline.txt) |
| `npm run test:antibot-browser` | real Chromium, no network, a local server that echoes request headers | 15 checks passed (the old launch fails the three signals, the current profile fails none for us-east, de, ph and ch, and the user agent and Accept-Language on the wire match the profile), [output](test-runs/2026-12-05-antibot-browser.txt) |
| `npm run test:antibot-live` | three local Tor clients as three SOCKS5 proxies, an address-echo page, and the worker's own rotation | 21 checks passed: three sessions left from three different addresses none of them this machine's, a session kept its address, a dead proxy was skipped, the pool refused a direct connection, and three worker executions rotated through Tor, [output](test-runs/2026-12-05-antibot-live-tor.txt) |
| `node scripts/mutation-check-antibot.mjs` | each of 58 deliberate breaks of the three files, run in a scratch copy against the offline test | 58 of 58 caught, [output](test-runs/2026-12-05-antibot-mutation-check.txt) |

## Run the live rotation test

Download the Tor expert bundle from torproject.org, verify its signature, and start three clients with these lines in `torrc1`, `torrc2` and `torrc3` (the ports and data directories differ):

```
SocksPort 127.0.0.1:9351
DataDirectory ./data1
```

Then:

```bash
TEST_PROXIES=socks5://127.0.0.1:9351,socks5://127.0.0.1:9352,socks5://127.0.0.1:9353 npm run test:antibot-live
```

The test compares against this machine's own address and never prints it.

## Limits

- The audit reads a public bot-test page and Tor exit addresses. It was not run against a production firewall or a commercial bot-management service, so it shows the browser stops giving itself away on the checks those pages use, not that a given site lets it in.
- It does nothing about CAPTCHAs.
- Tor exits are a stand-in for rented proxies: the rotation code is the same, the addresses are not residential.
- The WebGL renderer is reported and not changed; a machine with no GPU draws with a software renderer and nothing here hides that.
- Google Cloud Run: the image runs as a local container (see the README), and there is no deploy to a Google Cloud project with billing.
