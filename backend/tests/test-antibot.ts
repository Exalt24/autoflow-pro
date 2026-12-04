// LIFESPAN: permanent
// Offline tests for src/antibot: the detection signals (judged from plain readings, no browser), the fingerprint profile, the proxy list parser and the proxy pool,
// including a property test that runs the pool through thousands of seeded random worlds and checks its rules against a model.
// Run: npm run test:antibot
import { judgeSignals, failures, type RawReading } from "../src/antibot/detectionProbe.js";
import { buildProfile, userAgentFor, mulberry32, REGIONS, VIEWPORTS, launchOptionsFor } from "../src/antibot/fingerprintProfile.js";
import { ProxyPool, NoProxyAvailable, parseProxyList, parseProxyUrl, isProxyFailure } from "../src/antibot/proxyPool.js";

let failed = 0;
let passed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) passed++;
  else {
    failed++;
    console.log(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`);
  }
};
const throws = (fn: () => unknown): boolean => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};

// ---------- detection signals ----------
const good: RawReading = {
  webdriver: false,
  userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
  platform: "Win32",
  languages: ["en-US"],
  language: "en-US",
  pluginCount: 5,
  hasChromeObject: true,
  notificationPermission: "denied",
  permissionsNotification: "denied",
  outerWidth: 1920,
  outerHeight: 1080,
  innerWidth: 1920,
  innerHeight: 1000,
  screenWidth: 1920,
  screenHeight: 1080,
  hardwareConcurrency: 8,
  timezone: "America/New_York",
  uaDataBrands: ["Chromium", "Google Chrome"],
  webglRenderer: "ANGLE (NVIDIA)",
};
const expected = { browserVersion: "156.0.7390.37", timezoneId: "America/New_York", locale: "en-US" };
const idsFailed = (raw: RawReading) => failures(judgeSignals(raw, expected)).map((s) => s.id);

check("a coherent reading fails nothing", idsFailed(good).length === 0, idsFailed(good).join());
const flips: [string, Partial<RawReading>, string][] = [
  ["webdriver true", { webdriver: true }, "webdriver"],
  ["HeadlessChrome in the user agent", { userAgent: good.userAgent.replace("Chrome/", "HeadlessChrome/") }, "headless-ua"],
  ["user agent older than the browser", { userAgent: good.userAgent.replace("156", "120") }, "ua-matches-browser"],
  ["Linux platform under a Windows user agent", { platform: "Linux x86_64" }, "ua-platform-matches-navigator"],
  ["a Headless brand in userAgentData", { uaDataBrands: ["HeadlessChrome", "Chromium"] }, "ua-data-brands"],
  ["no languages", { languages: [], language: "" }, "languages"],
  ["language differs from the first of the list", { languages: ["de-DE", "en-US"] }, "languages"],
  ["locale differs from the one asked for", { languages: ["de-DE"], language: "de-DE" }, "locale"],
  ["no plugins", { pluginCount: 0 }, "plugins"],
  ["no window.chrome", { hasChromeObject: false }, "chrome-object"],
  ["notification permission denied but the query says prompt", { permissionsNotification: "prompt" }, "notification-permission"],
  ["zero outer size", { outerWidth: 0, outerHeight: 0, innerWidth: 0, innerHeight: 0 }, "window-size"],
  ["outer window narrower than the page inside it", { outerWidth: 1000, outerHeight: 700 }, "window-size"],
  ["language missing from both the list and the single value", { languages: [], language: undefined as unknown as string }, "languages"],
  ["screen smaller than the window", { screenWidth: 800, screenHeight: 600 }, "screen-size"],
  ["one core", { hardwareConcurrency: 1 }, "cores"],
  ["another timezone", { timezone: "Asia/Manila" }, "timezone"],
];
for (const [name, patch, id] of flips) {
  const ids = idsFailed({ ...good, ...patch });
  check(`${name} fails ${id}`, ids.includes(id), ids.join());
  check(`${name} fails nothing else that was fine`, ids.every((x) => x === id || (patch.languages && x === "locale")), ids.join());
}
check("a software renderer is reported and never fails the audit", judgeSignals({ ...good, webglRenderer: "SwiftShader" }, expected).find((s) => s.id === "webgl-renderer")?.info === true && idsFailed({ ...good, webglRenderer: "SwiftShader" }).length === 0);
check("userAgentData not exposed (a page that is not a secure context) passes", idsFailed({ ...good, uaDataBrands: null }).length === 0);

// ---------- fingerprint profile ----------
check("user agent carries the real major version", userAgentFor("156.0.7390.37", "win32").includes("Chrome/156.0.0.0"));
check("user agent follows the host platform: windows", userAgentFor("156.0.1.1", "win32").includes("Windows NT 10.0"));
check("user agent follows the host platform: mac", userAgentFor("156.0.1.1", "darwin").includes("Macintosh"));
check("user agent follows the host platform: linux", userAgentFor("156.0.1.1", "linux").includes("X11; Linux"));
check("a version that is not a number is refused", throws(() => userAgentFor("abc.1", "win32")));
check("the same seed gives the same profile", JSON.stringify(buildProfile({ browserVersion: "156.0.1.1", seed: 42 })) === JSON.stringify(buildProfile({ browserVersion: "156.0.1.1", seed: 42 })));
check("an unknown region is refused", throws(() => buildProfile({ browserVersion: "156.0.1.1", seed: 1, region: "mars" })));
const seenViewports = new Set<string>();
const seenRegions = new Set<string>();
for (let seed = 0; seed < 400; seed++) {
  const p = buildProfile({ browserVersion: "156.0.7390.37", seed, hostPlatform: "win32" });
  const region = REGIONS.find((r) => r.id === p.region)!;
  const o = p.contextOptions;
  seenViewports.add(`${o.viewport!.width}x${o.viewport!.height}`);
  seenRegions.add(p.region);
  check(`profile ${seed}: locale and timezone are the region's`, p.locale === region.locale && p.timezoneId === region.timezoneId && o.locale === region.locale && o.timezoneId === region.timezoneId);
  check(`profile ${seed}: Accept-Language starts with the locale`, (o.extraHTTPHeaders?.["Accept-Language"] ?? "").startsWith(region.locale));
  check(`profile ${seed}: the screen is at least the window`, o.screen!.width >= o.viewport!.width && o.screen!.height >= o.viewport!.height);
  check(`profile ${seed}: the viewport is a listed one`, VIEWPORTS.some((v) => v.width === o.viewport!.width && v.height === o.viewport!.height));
  check(`profile ${seed}: user agent is the one for the version`, o.userAgent === userAgentFor("156.0.7390.37", "win32"));
}
check("400 profiles use more than one viewport and more than one region", seenViewports.size > 3 && seenRegions.size > 3);
const args = launchOptionsFor().args ?? [];
check("launch flags keep site isolation on and the GPU on", !args.some((a) => /site-per-process|IsolateOrigins|disable-gpu/.test(a)));
check("launch flags hide the automation flag", args.includes("--disable-blink-features=AutomationControlled"));
check("the proxy goes into the launch options", launchOptionsFor({ server: "http://h:1" }).proxy?.server === "http://h:1");

// ---------- proxy list ----------
check("an http proxy with credentials parses", JSON.stringify(parseProxyUrl("http://us%40er:p%40ss@host.example:8080")) === JSON.stringify({ server: "http://host.example:8080", username: "us@er", password: "p@ss" }));
check("a socks5 proxy without credentials parses", parseProxyUrl("socks5://127.0.0.1:9050").server === "socks5://127.0.0.1:9050");
check("socks5 with credentials is refused (Chromium would ignore them)", throws(() => parseProxyUrl("socks5://u:p@host:1080")));
check("an unsupported scheme is refused", throws(() => parseProxyUrl("ftp://host:2121")));
check("a missing port is refused", throws(() => parseProxyUrl("http://host")));
check("text that is not an address is refused", throws(() => parseProxyUrl("not a proxy")));
check("a list drops blanks and repeats", JSON.stringify(parseProxyList("http://a:1,\n,http://b:2, http://a:1")) === JSON.stringify(["http://a:1", "http://b:2"]));
check("a bad entry in the list throws", throws(() => parseProxyList("http://a:1,nope")));
check("an unset list is empty", parseProxyList(undefined).length === 0);
check("Chromium's proxy error texts are recognised", ["net::ERR_PROXY_CONNECTION_FAILED", "net::ERR_TUNNEL_CONNECTION_FAILED", "net::ERR_SOCKS_CONNECTION_FAILED"].every(isProxyFailure));
check("a site's own error is not taken for a proxy failure", !isProxyFailure("net::ERR_NAME_NOT_RESOLVED") && !isProxyFailure("Timeout 30000ms exceeded"));

// ---------- proxy pool, by example ----------
{
  let t = 1000;
  const pool = new ProxyPool(["http://a:1", "http://b:2", "http://c:3"], { cooldownMs: 100, maxConsecutiveFailures: 3, now: () => t });
  check("sessions take the proxies in turn", pool.assign("s1") === "http://a:1" && pool.assign("s2") === "http://b:2" && pool.assign("s3") === "http://c:3" && pool.assign("s4") === "http://a:1");
  check("a session keeps its proxy", pool.assign("s2") === "http://b:2" && pool.assign("s2") === "http://b:2");
  pool.fail("http://b:2");
  check("a session whose proxy failed is moved", pool.assign("s2") !== "http://b:2");
  check("a failed proxy is skipped for new sessions during the cool-down", ["n1", "n2", "n3", "n4"].every((k) => pool.assign(k) !== "http://b:2"));
  t += 100;
  check("the cool-down ends", (() => { pool.release("zz"); const got = new Set(["m1", "m2", "m3", "m4", "m5", "m6"].map((k) => pool.assign(k))); return got.has("http://b:2"); })());
  pool.fail("http://a:1");
  pool.fail("http://a:1");
  t += 100;
  pool.fail("http://a:1");
  t += 10_000;
  check("three failures in a row drop a proxy for good", ["q1", "q2", "q3", "q4", "q5", "q6"].every((k) => pool.assign(k) !== "http://a:1"));
  pool.reset("http://a:1");
  check("reset brings it back", new Set(["r1", "r2", "r3", "r4", "r5", "r6"].map((k) => pool.assign(k))).has("http://a:1"));
  pool.fail("http://c:3");
  pool.succeed("http://c:3");
  pool.fail("http://c:3");
  check("a success in between resets the run of failures", pool.stats().find((s) => s.proxy === "http://c:3")!.consecutiveFailures === 1);
  check("an unknown proxy's failure is ignored", (() => { pool.fail("http://zzz:9"); return pool.stats().length === 3; })());
  check("an empty pool is refused", throws(() => new ProxyPool([])));
  check("a pool refuses a bad entry", throws(() => new ProxyPool(["nope"])));
}
{
  const pool = new ProxyPool(["http://a:1"], { cooldownMs: 1000, now: () => 0 });
  pool.fail(pool.assign("s"));
  let refused = false;
  try {
    pool.assign("t");
  } catch (e) {
    refused = e instanceof NoProxyAvailable;
  }
  check("with every proxy cooling down the pool throws and never returns a direct connection", refused);
}

// ---------- proxy pool, property test ----------
// Dimensions varied together: pool size, how many sessions share the pool, how often proxies fail, how long they cool, how many failures drop one, time moving in
// uneven jumps, sessions that end and come back under the same key, and failures reported for proxies the pool never held.
// The model re-derives from its own record which proxies are usable at each moment; the pool must agree on every answer.
function world(seed: number): { ok: boolean; why: string } {
  const rng = mulberry32(seed);
  const n = 1 + Math.floor(rng() * 6);
  const proxies = Array.from({ length: n }, (_, i) => `http://p${i}:${1000 + i}`);
  const cooldown = 1 + Math.floor(rng() * 200);
  const maxFail = 1 + Math.floor(rng() * 4);
  let now = Math.floor(rng() * 1000);
  const pool = new ProxyPool(proxies, { cooldownMs: cooldown, maxConsecutiveFailures: maxFail, now: () => now });
  const m = new Map(proxies.map((p) => [p, { until: 0, run: 0, dropped: false, assigned: 0 }]));
  const held = new Map<string, string>();
  const usable = (p: string) => !m.get(p)!.dropped && m.get(p)!.until <= now;
  let cursor = 0;
  for (let step = 0; step < 300; step++) {
    const r = rng();
    const key = `k${Math.floor(rng() * 8)}`;
    if (r < 0.4) {
      const modelHeld = held.get(key);
      let expectProxy: string | null = null;
      if (modelHeld && usable(modelHeld)) expectProxy = modelHeld;
      else {
        for (let i = 0; i < n; i++) {
          const p = proxies[cursor % n];
          cursor++;
          if (usable(p)) {
            expectProxy = p;
            held.set(key, p);
            m.get(p)!.assigned++;
            break;
          }
        }
      }
      let got: string | null = null;
      try {
        got = pool.assign(key);
      } catch (e) {
        if (!(e instanceof NoProxyAvailable)) return { ok: false, why: `step ${step}: unexpected error ${e}` };
      }
      if (got !== expectProxy) return { ok: false, why: `step ${step}: assign(${key}) gave ${got}, model says ${expectProxy}` };
      if (got !== null && !proxies.includes(got)) return { ok: false, why: `step ${step}: ${got} is not in the list` };
      if (got !== null && !usable(got)) return { ok: false, why: `step ${step}: handed out ${got} while it was cooling or dropped` };
    } else if (r < 0.6) {
      const p = rng() < 0.1 ? "http://stranger:9" : proxies[Math.floor(rng() * n)];
      pool.fail(p);
      const s = m.get(p);
      if (s) {
        s.run++;
        s.until = now + cooldown;
        if (s.run >= maxFail) s.dropped = true;
      }
    } else if (r < 0.7) {
      const p = proxies[Math.floor(rng() * n)];
      pool.succeed(p);
      m.get(p)!.run = 0;
    } else if (r < 0.8) {
      pool.release(key);
      held.delete(key);
    } else if (r < 0.83) {
      const p = proxies[Math.floor(rng() * n)];
      pool.reset(p);
      Object.assign(m.get(p)!, { until: 0, run: 0, dropped: false });
    } else {
      now += Math.floor(rng() * rng() * 2 * cooldown);
    }
    for (const s of pool.stats()) {
      const ms = m.get(s.proxy)!;
      if (s.dropped !== ms.dropped || s.consecutiveFailures !== ms.run || s.assigned !== ms.assigned)
        return { ok: false, why: `step ${step}: stats for ${s.proxy} are ${JSON.stringify(s)}, model ${JSON.stringify(ms)}` };
    }
  }
  return { ok: true, why: "" };
}
let badWorlds = 0;
for (let seed = 1; seed <= 3000; seed++) {
  const r = world(seed);
  if (!r.ok) {
    badWorlds++;
    if (badWorlds <= 3) console.log(`FAIL  world ${seed}: ${r.why}`);
  }
}
check("3000 seeded worlds of 300 steps each: the pool agrees with the model on every answer and every count", badWorlds === 0, `${badWorlds} worlds disagreed`);

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
