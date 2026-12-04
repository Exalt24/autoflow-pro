// LIFESPAN: permanent
// Mutation check for backend/src/antibot (detection signals, fingerprint profile, proxy list and pool). Each mutant breaks one rule in a scratch copy of the
// backend and `tests/test-antibot.ts` must go red; the real files are never touched. A mutant the tests do not notice is a test that is missing.
// Run: node scripts/mutation-check-antibot.mjs [check]       (`check` only confirms every mutation target still exists in the code)
// MUT_JOBS sets how many mutants run at once (default 6).
import { cpSync, mkdtempSync, readFileSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const A = "backend/src/antibot/";
const POOL = `${A}proxyPool.ts`;
const PROF = `${A}fingerprintProfile.ts`;
const PROBE = `${A}detectionProbe.ts`;

const m = (name, file, from, to) => ({ name, edits: [{ file, from, to }] });

const mutants = [
  // ---- proxy pool
  m("a session keeps its proxy after it failed", POOL, "if (held && this.usable(held)) return held;", "if (held) return held;"),
  m("a proxy is usable one tick too early", POOL, "return !s.dropped && s.coolingUntil <= this.now();", "return !s.dropped && s.coolingUntil < this.now();"),
  m("a failure sets no cool-down", POOL, "s.coolingUntil = this.now() + this.cooldownMs;", ""),
  m("the cool-down is counted from time zero", POOL, "s.coolingUntil = this.now() + this.cooldownMs;", "s.coolingUntil = this.cooldownMs;"),
  m("a proxy is dropped one failure too late", POOL, "if (s.consecutiveFailures >= this.maxFailures) s.dropped = true;", "if (s.consecutiveFailures > this.maxFailures) s.dropped = true;"),
  m("a proxy is never dropped", POOL, "if (s.consecutiveFailures >= this.maxFailures) s.dropped = true;", ""),
  m("a success does not clear the run of failures", POOL, "if (s) s.consecutiveFailures = 0;", "if (s) s.consecutiveFailures += 0;"),
  m("a failure does not count", POOL, "s.failures++;\n    s.consecutiveFailures++;", "s.failures++;"),
  m("with every proxy cooling the pool hands out the first one", POOL, "    throw new NoProxyAvailable();\n  }\n\n  fail", "    return this.proxies[0];\n  }\n\n  fail"),
  m("an assignment is not counted", POOL, "        this.state.get(p)!.assigned++;\n", ""),
  m("a new assignment is not remembered for the session", POOL, "        this.sessions.set(sessionKey, p);\n", ""),
  m("release does nothing", POOL, "    this.sessions.delete(sessionKey);\n", ""),
  m("reset leaves a dropped proxy dropped", POOL, "{ consecutiveFailures: 0, coolingUntil: 0, dropped: false }", "{ consecutiveFailures: 0, coolingUntil: 0 }"),
  m("a failure for a proxy the pool does not hold throws", POOL, "    const s = this.state.get(proxy);\n    if (!s) return;\n    s.failures++;", "    const s = this.state.get(proxy)!;\n    s.failures++;"),
  m("the pool does not look at its entries", POOL, "    for (const p of proxies) {\n      parseProxyUrl(p);\n      this.state.set", "    for (const p of proxies) {\n      this.state.set"),
  m("an empty pool is accepted", POOL, 'if (proxies.length === 0) throw new Error("a pool needs at least one proxy");', ""),
  m("the cursor does not move past a skipped proxy", POOL, "      const p = this.proxies[this.cursor % this.proxies.length];\n      this.cursor++;", "      const p = this.proxies[this.cursor % this.proxies.length];"),
  // ---- proxy list
  m("socks5 with credentials is accepted", POOL, 'if (u.protocol === "socks5:" && (username || password)) {', "if (false) {"),
  m("any scheme is accepted", POOL, "if (!ALLOWED.has(u.protocol))", "if (false)"),
  m("a proxy with no port is accepted", POOL, "if (!u.hostname || !u.port)", "if (!u.hostname)"),
  m("credentials are not decoded", POOL, "const username = decodeURIComponent(u.username);", "const username = u.username;"),
  m("the list does not check its entries", POOL, "    if (!p) continue;\n    parseProxyUrl(p);", "    if (!p) continue;"),
  m("the list keeps blank entries", POOL, "    if (!p) continue;\n", ""),
  m("a proxy error is not recognised as one", POOL, "ERR_PROXY|ERR_TUNNEL_CONNECTION_FAILED|ERR_SOCKS_CONNECTION|ERR_NO_SUPPORTED_PROXIES", "ERR_PROXY|ERR_TUNNEL_CONNECTION_FAILED|ERR_NO_SUPPORTED_PROXIES"),
  m("a site error is taken for a proxy error", POOL, "ERR_PROXY|ERR_TUNNEL", "ERR_|ERR_TUNNEL"),
  // ---- fingerprint profile
  m("the user agent is a fixed version", PROF, "Chrome/${major}.0.0.0 Safari/537.36`;", "Chrome/120.0.0.0 Safari/537.36`;"),
  m("a version that is not a number is accepted", PROF, "if (!/^\\d+$/.test(major))", "if (false)"),
  m("the user agent claims Linux on a Windows host", PROF, 'if (host === "win32") return "Windows NT 10.0; Win64; x64";\n', ""),
  m("the context timezone is not the region's", PROF, "      timezoneId: region.timezoneId,\n      extraHTTPHeaders", '      timezoneId: "UTC",\n      extraHTTPHeaders'),
  m("the context locale is not the region's", PROF, "      locale: region.locale,\n      timezoneId", '      locale: "en-US",\n      timezoneId'),
  m("Accept-Language is always American", PROF, '{ "Accept-Language": region.acceptLanguage }', '{ "Accept-Language": "en-US,en;q=0.9" }'),
  m("the screen can be smaller than the window", PROF, "width: Math.max(viewport.width, 1920)", "width: 800"),
  m("an unknown region is silently replaced", PROF, "if (input.region && region.id !== input.region) throw", "if (false) throw"),
  m("the profile is not repeatable from its seed", PROF, "const rng = mulberry32(input.seed);", "const rng = mulberry32(Math.floor(Math.random() * 1e9));"),
  m("the viewport is always the first one", PROF, "const viewport = VIEWPORTS[Math.floor(rng() * VIEWPORTS.length)];", "const viewport = VIEWPORTS[0];"),
  m("the region is always the first one", PROF, "REGIONS.find((r) => r.id === input.region) ?? REGIONS[Math.floor(rng() * REGIONS.length)]", "REGIONS.find((r) => r.id === input.region) ?? REGIONS[0]"),
  m("the GPU is switched off again", PROF, '      "--disable-dev-shm-usage",\n', '      "--disable-dev-shm-usage",\n      "--disable-gpu",\n'),
  m("site isolation is switched off again", PROF, '      "--disable-dev-shm-usage",\n', '      "--disable-dev-shm-usage",\n      "--disable-features=IsolateOrigins,site-per-process",\n'),
  m("the automation flag is no longer hidden", PROF, '      "--disable-blink-features=AutomationControlled",\n', ""),
  m("the proxy is not passed to the launch", PROF, "    ...(proxy ? { proxy } : {}),\n", ""),
  // ---- detection signals
  m("webdriver is never reported", PROBE, 'ok: raw.webdriver !== true,', "ok: true,"),
  m("a Headless user agent is never reported", PROBE, 'ok: !/Headless/i.test(raw.userAgent)', "ok: true"),
  m("a user agent older than the browser is never reported", PROBE, "ok: uaMajor === majorOf(expected.browserVersion),", "ok: true,"),
  m("a platform that disagrees with the user agent is never reported", PROBE, "ok: raw.platform.startsWith(uaPlatform),", "ok: true,"),
  m("a Headless brand in userAgentData is never reported", PROBE, "ok: raw.uaDataBrands === null || !raw.uaDataBrands.some((b) => /Headless/i.test(b)),", "ok: true,"),
  m("an empty language list passes", PROBE, "ok: raw.languages.length > 0 && raw.languages[0] === raw.language,", "ok: raw.languages[0] === raw.language,"),
  m("a language that is not the first of the list passes", PROBE, "ok: raw.languages.length > 0 && raw.languages[0] === raw.language,", "ok: raw.languages.length > 0,"),
  m("a wrong locale passes", PROBE, 'ok: (raw.language ?? "").toLowerCase().startsWith(expected.locale.toLowerCase().slice(0, 2)),', "ok: true,"),
  m("no plugins passes", PROBE, "ok: raw.pluginCount > 0,", "ok: true,"),
  m("a missing window.chrome passes", PROBE, "ok: raw.hasChromeObject,", "ok: true,"),
  m("the notification permission mismatch passes", PROBE, 'const notificationsMismatch = raw.notificationPermission === "denied" && raw.permissionsNotification === "prompt";', "const notificationsMismatch = false;"),
  m("a zero outer window passes", PROBE, "ok: raw.outerWidth > 0 && raw.outerHeight > 0 && raw.outerWidth >= raw.innerWidth,", "ok: raw.outerWidth >= raw.innerWidth,"),
  m("an outer window narrower than the inner passes", PROBE, "ok: raw.outerWidth > 0 && raw.outerHeight > 0 && raw.outerWidth >= raw.innerWidth,", "ok: raw.outerWidth > 0 && raw.outerHeight > 0,"),
  m("a screen smaller than the window passes", PROBE, "ok: raw.screenWidth >= raw.innerWidth && raw.screenHeight >= raw.innerHeight,", "ok: true,"),
  m("one core passes", PROBE, "ok: raw.hardwareConcurrency >= 2,", "ok: raw.hardwareConcurrency >= 1,"),
  m("a wrong timezone passes", PROBE, "ok: raw.timezone === expected.timezoneId,", "ok: true,"),
  m("a software renderer fails the audit", PROBE, 'id: "webgl-renderer", ok: true, info: true,', 'id: "webgl-renderer", ok: /SwiftShader/.test(raw.webglRenderer) ? false : true, info: false,'),
  m("userAgentData that is not exposed fails", PROBE, "ok: raw.uaDataBrands === null || !raw.uaDataBrands.some", "ok: raw.uaDataBrands !== null && !raw.uaDataBrands.some"),
];

function scratch(mutant) {
  const dir = mkdtempSync(join(tmpdir(), "antibot-mutant-"));
  const keep = (src) => !/[\\/](node_modules|dist)([\\/]|$)/.test(src);
  for (const sub of ["backend/src", "backend/tests", "backend/package.json", "backend/tsconfig.json"]) cpSync(join(root, sub), join(dir, sub), { recursive: true, filter: keep });
  symlinkSync(join(root, "backend", "node_modules"), join(dir, "backend", "node_modules"), "junction");
  if (mutant) {
    for (const e of mutant.edits) {
      const path = join(dir, e.file);
      const text = readFileSync(path, "utf8").replace(/\r\n/g, "\n");
      if (!text.includes(e.from)) throw new Error(`mutation target not found in ${e.file}: ${e.from}`);
      writeFileSync(path, text.replace(e.from, () => e.to));
    }
  }
  return dir;
}

function cleanup(dir) {
  try {
    rmdirSync(join(dir, "backend", "node_modules")); // drop the junction first so the real modules are never walked
  } catch {}
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch (e) {
    console.log(`note: could not remove ${dir} (${e.code})`);
  }
}

function runTest(dir) {
  return new Promise((resolveRun) => {
    const child = spawn("npx tsx tests/test-antibot.ts", { cwd: join(dir, "backend"), env: process.env, shell: true });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill(), 240000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolveRun({ status, out });
    });
  });
}

// A failing check line is the clean signal. A crash counts only when it is a runtime error from the code under test, so a broken harness
// (a syntax error in the mutated copy, a missing module) can never pass as a catch.
const HARNESS_TROUBLE = /SyntaxError|Transform failed|Cannot find module|ERR_MODULE_NOT_FOUND|ERR_UNKNOWN|ENOENT|EPERM/;
function verdict(r) {
  const failing = r.out.split("\n").filter((l) => /^FAIL {2}/.test(l)).slice(0, 2).map((l) => l.trim());
  if (r.status !== 0 && failing.length > 0) return { red: true, note: `first red: ${failing.join(" | ")}` };
  const lines = r.out.split("\n");
  const firstAt = lines.findIndex((l) => /^\s+at /.test(l));
  const crash = firstAt > 0 && /^Node\.js v/m.test(r.out) ? lines.slice(0, firstAt).reverse().find((l) => l.trim() !== "") : undefined;
  if (r.status !== 0 && r.status !== null && crash && !HARNESS_TROUBLE.test(r.out)) return { red: true, note: `test crashed: ${crash.trim().slice(0, 140)}` };
  return { red: false, note: `no failing check line, last output: ${r.out.trim().split("\n").slice(-4).join(" / ")}` };
}

async function pool(items, jobs, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: jobs }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]);
      }
    }),
  );
  return results;
}

if (process.argv[2] === "check") {
  let missing = 0;
  for (const mu of mutants) {
    for (const e of mu.edits) {
      const text = readFileSync(join(root, e.file), "utf8").replace(/\r\n/g, "\n");
      if (!text.includes(e.from)) {
        missing++;
        console.log(`MISSING  ${mu.name}: ${e.from.slice(0, 90)}`);
      }
    }
  }
  console.log(`${mutants.length} mutants, ${missing} with a target that is not in the code`);
  process.exit(missing === 0 ? 0 : 1);
}

// The unmutated copy must pass first, or a "killed" mutant could just be a broken harness.
{
  const dir = scratch(null);
  const r = await runTest(dir);
  cleanup(dir);
  console.log(`${r.status === 0 ? "BASELINE PASS" : "BASELINE FAIL"}  tests on the unmutated copy`);
  if (r.status !== 0) {
    console.log(r.out.slice(-1500));
    process.exit(1);
  }
}
const jobs = Number(process.env.MUT_JOBS ?? 6);
const results = await pool(mutants, jobs, async (mu) => {
  const dir = scratch(mu);
  const r = await runTest(dir);
  cleanup(dir);
  return { mu, ...verdict(r) };
});
let killed = 0;
for (const r of results) {
  console.log(`${r.red ? "KILLED  " : "SURVIVED"}  ${r.mu.name}  (${r.note})`);
  if (r.red) killed++;
}
console.log(`\n${killed} of ${results.length} mutants killed`);
process.exit(killed === results.length ? 0 : 1);
