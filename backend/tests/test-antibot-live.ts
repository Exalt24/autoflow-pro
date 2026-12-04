// LIFESPAN: permanent
// Proxy rotation with real outgoing addresses. Three local Tor clients (each its own SOCKS5 port) stand in for three proxies; a Chromium session goes out through
// each one and a public address-echo page (check.torproject.org/api/ip) says which address the request came from. It checks that
//   - three sessions leave from three different addresses, none of them this machine's own,
//   - a session keeps its address across requests (sticky),
//   - a dead proxy in the list is skipped once it has failed, and the pool never falls back to a direct connection.
// Needs three SOCKS5 proxies in TEST_PROXIES (comma separated), for example Tor on 127.0.0.1:9351, 9352 and 9353 (docs/antibot.md says how to start them).
// This machine's own address is compared and never printed.
// Run: TEST_PROXIES=socks5://127.0.0.1:9351,socks5://127.0.0.1:9352,socks5://127.0.0.1:9353 npx tsx tests/test-antibot-live.ts
import { chromium } from "playwright-core";
import { ProxyPool, NoProxyAvailable, parseProxyList, parseProxyUrl, isProxyFailure } from "../src/antibot/proxyPool.js";
import { buildProfile, launchOptionsFor } from "../src/antibot/fingerprintProfile.js";

let failed = 0;
let passed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n      ${detail}`}`);
  if (ok) passed++;
  else failed++;
};

const proxies = parseProxyList(process.env.TEST_PROXIES);
if (proxies.length < 3) {
  console.error("TEST_PROXIES needs three SOCKS5 proxies, e.g. socks5://127.0.0.1:9351,socks5://127.0.0.1:9352,socks5://127.0.0.1:9353");
  process.exit(2);
}

type Echo = { IsTor: boolean; IP: string };
const ECHO = "https://check.torproject.org/api/ip";

// A Tor circuit now and then answers with an empty response; the echo is retried on a fresh session, never on a proxy that is down (attempts 1).
async function sessionEcho(proxy: string | null, requests: number, attempts = 3): Promise<Echo[]> {
  for (let n = 1; ; n++) {
    try {
      return await sessionEchoOnce(proxy, requests);
    } catch (e) {
      if (n >= attempts) throw e;
      console.log(`      retry ${n} after: ${(e as Error).message.split("\n")[0]}`);
    }
  }
}

async function sessionEchoOnce(proxy: string | null, requests: number): Promise<Echo[]> {
  const probe = await chromium.launch({ ...launchOptionsFor(proxy ? parseProxyUrl(proxy) : undefined) });
  const profile = buildProfile({ browserVersion: probe.version(), seed: 7, region: "us-east" });
  const context = await probe.newContext(profile.contextOptions);
  const page = await context.newPage();
  const out: Echo[] = [];
  try {
    for (let i = 0; i < requests; i++) {
      await page.goto(ECHO, { waitUntil: "load", timeout: 90000 });
      out.push(JSON.parse(await page.evaluate(() => document.body.innerText)) as Echo);
    }
  } finally {
    await probe.close();
  }
  return out;
}

const own = (await sessionEcho(null, 1))[0];
check("this machine's own address is read and is not a Tor address", own.IsTor === false);

const pool = new ProxyPool(proxies);
const seen = new Map<string, string>();
for (const key of ["session-a", "session-b", "session-c"]) {
  const proxy = pool.assign(key);
  const echoes = await sessionEcho(proxy, 2);
  check(`${key} goes out through ${proxy} and the echo page says Tor`, echoes.every((e) => e.IsTor === true), JSON.stringify(echoes));
  check(`${key} keeps one address across two requests`, echoes[0].IP === echoes[1].IP, `${echoes[0].IP} then ${echoes[1].IP}`);
  check(`${key} does not leave from this machine's address`, echoes[0].IP !== own.IP);
  seen.set(key, echoes[0].IP);
  console.log(`      ${key}: exit address ${echoes[0].IP}`);
}
check("three sessions left from three different addresses", new Set(seen.values()).size === 3, JSON.stringify([...seen.values()]));

// A dead proxy in the list: the first session that lands on it fails with a proxy error, the pool takes it out, the next session is served by a live one.
const withDead = new ProxyPool(["socks5://127.0.0.1:9", ...proxies.slice(0, 2)], { cooldownMs: 60_000 });
const first = withDead.assign("s1");
check("the first turn of the rotation is the dead proxy", first === "socks5://127.0.0.1:9");
let message = "";
try {
  await sessionEcho(first, 1, 1);
} catch (e) {
  message = (e as Error).message;
}
check("a session through the dead proxy fails with an error that names the proxy", isProxyFailure(message), message.split("\n")[0]);
withDead.fail(first);
withDead.release("s1");
const second = withDead.assign("s2");
check("the next session is given a live proxy", second !== first, second);
const echo2 = await sessionEcho(second, 1);
check("and it goes out through Tor", echo2[0].IsTor === true);
const stats = withDead.stats().find((s) => s.proxy === first)!;
check("the dead proxy is cooling down", stats.coolingUntil > Date.now() && stats.failures === 1);

const allDead = new ProxyPool(["socks5://127.0.0.1:9"], { cooldownMs: 60_000 });
allDead.fail(allDead.assign("x"));
let refused = false;
try {
  allDead.assign("y");
} catch (e) {
  refused = e instanceof NoProxyAvailable;
}
check("with every proxy cooling down the pool refuses; it does not hand back a direct connection", refused);

// The same rotation inside the worker: AutomationEngine reads PROXY_LIST, gives each execution its own proxy and runs the workflow through it.
process.env.PROXY_LIST = proxies.join(",");
const { AutomationEngine } = await import("../src/services/AutomationEngine.js");
const engine = new AutomationEngine({ headless: true, timeout: 90000 });
const engineIps: string[] = [];
for (const id of ["run-1", "run-2", "run-3"]) {
  const ctx = {
    executionId: id,
    workflowId: "w",
    userId: "u",
    definition: { steps: [{ id: "n", type: "navigate", config: { url: ECHO } }, { id: "e", type: "extract", config: { selector: "body" } }] },
    variables: {},
    extractedData: {} as Record<string, unknown>,
  };
  await engine.executeWorkflow(ctx as never);
  const text = JSON.stringify(ctx.extractedData);
  const ip = /(\d{1,3}(?:\.\d{1,3}){3})/.exec(text)?.[1] ?? "none";
  check(`worker execution ${id} read the echo page and it says Tor`, /IsTor\\?":\s*true/.test(text), text.slice(0, 200));
  engineIps.push(ip);
  console.log(`      ${id}: exit address ${ip}`);
}
await engine.shutdown();
check("three worker executions left from three different addresses", new Set(engineIps).size === 3 && !engineIps.includes(own.IP), JSON.stringify(engineIps));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
