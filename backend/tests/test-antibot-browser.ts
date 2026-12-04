// LIFESPAN: permanent
// Real Chromium, no network. The old launch settings (hard-coded Chrome 120 user agent on the default headless shell) must fail the signals a detection script reads,
// and the current profile (user agent from the real build, the full Chromium in its new headless mode) must fail none. A reading of a page that fails a signal for a
// reason the browser cannot show (a software renderer) is reported by the probe and never counts.
// Needs the full Chromium: npx playwright-core install chromium
// Run: npm run test:antibot-browser
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium } from "playwright-core";
import { probePage, failures } from "../src/antibot/detectionProbe.js";
import { buildProfile, launchOptionsFor } from "../src/antibot/fingerprintProfile.js";
import { STEALTH_LAUNCH_ARGS, STEALTH_CONTEXT_OPTIONS, randomizedViewport } from "../src/utils/humanBehavior.js";

let failed = 0;
let passed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n      ${detail}`}`);
  if (ok) passed++;
  else failed++;
};

// The launch AutomationEngine used before src/antibot existed.
const legacy = await chromium.launch({ headless: true, args: STEALTH_LAUNCH_ARGS });
{
  const context = await legacy.newContext({
    viewport: randomizedViewport(),
    ...STEALTH_CONTEXT_OPTIONS,
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  });
  const page = await context.newPage();
  await page.goto("about:blank");
  const bad = failures(await probePage(page, { browserVersion: legacy.version(), timezoneId: STEALTH_CONTEXT_OPTIONS.timezoneId, locale: STEALTH_CONTEXT_OPTIONS.locale })).map((s) => s.id);
  check("the old launch fails the user agent against build check", bad.includes("ua-matches-browser"), bad.join());
  check("the old launch fails the plugins check", bad.includes("plugins"), bad.join());
  check("the old launch fails the window.chrome check", bad.includes("chrome-object"), bad.join());
  await context.close();
}
await legacy.close();

// A page on this machine that answers with the request headers it received.
const echo = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ ua: req.headers["user-agent"], lang: req.headers["accept-language"] }));
});
await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
const echoUrl = `http://127.0.0.1:${(echo.address() as AddressInfo).port}/`;

for (const [seed, region] of [[1, "us-east"], [2, "de"], [3, "ph"], [4, "ch"]] as const) {
  const browser = await chromium.launch(launchOptionsFor());
  const profile = buildProfile({ browserVersion: browser.version(), seed, region });
  const context = await browser.newContext(profile.contextOptions);
  const page = await context.newPage();
  await page.goto("about:blank");
  const bad = failures(await probePage(page, { browserVersion: browser.version(), timezoneId: profile.timezoneId, locale: profile.locale }));
  check(`the current profile for ${region} fails no signal`, bad.length === 0, bad.map((s) => `${s.id}: ${s.detail}`).join(" | "));
  await page.goto(echoUrl);
  const seen = JSON.parse(await page.evaluate(() => document.body.innerText)) as { ua: string; lang: string };
  check(`the ${region} request carries the profile's user agent`, seen.ua === profile.userAgent, seen.ua);
  check(`the ${region} request carries the Accept-Language of its locale`, seen.lang.startsWith(profile.locale), seen.lang);
  await context.close();
  await browser.close();
}

echo.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
