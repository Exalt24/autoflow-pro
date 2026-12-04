// LIFESPAN: permanent
// Launches the worker's browser the way AutomationEngine launched it before the antibot module (profile "legacy") and the way it launches now (profile "current"),
// reads the signals a detection script reads (src/antibot/detectionProbe.ts), and with --external also loads a public bot-test page (bot.sannysoft.com) and reads its verdict.
// Run: npx tsx tests/antibot-audit.ts [--profile legacy|current|both] [--external] [--headed] [--proxy socks5://127.0.0.1:9050]
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright-core";
import { probePage, failures, type Signal } from "../src/antibot/detectionProbe.js";
import { STEALTH_LAUNCH_ARGS, STEALTH_CONTEXT_OPTIONS, randomizedViewport } from "../src/utils/humanBehavior.js";
import { buildProfile, launchOptionsFor } from "../src/antibot/fingerprintProfile.js";

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const flag = (name: string): boolean => process.argv.includes(name);

const LEGACY_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

type Launched = { browser: Browser; contextOptions: BrowserContextOptions; timezoneId: string; locale: string };

async function launch(profile: "legacy" | "current", headless: boolean, proxy?: string): Promise<Launched> {
  if (profile === "legacy") {
    const browser = await chromium.launch({ headless, args: STEALTH_LAUNCH_ARGS, ...(proxy ? { proxy: { server: proxy } } : {}) });
    return {
      browser,
      contextOptions: { viewport: randomizedViewport(), ...STEALTH_CONTEXT_OPTIONS, userAgent: LEGACY_UA },
      timezoneId: STEALTH_CONTEXT_OPTIONS.timezoneId,
      locale: STEALTH_CONTEXT_OPTIONS.locale,
    };
  }
  const probeBrowser = await chromium.launch({ headless, args: launchOptionsFor().args });
  const version = probeBrowser.version();
  await probeBrowser.close();
  const profileSet = buildProfile({ browserVersion: version, seed: Number(arg("--seed") ?? Date.now() % 100000) });
  const browser = await chromium.launch({ headless, ...launchOptionsFor(proxy ? { server: proxy } : undefined) });
  return { browser, contextOptions: profileSet.contextOptions, timezoneId: profileSet.timezoneId, locale: profileSet.locale };
}

async function readSannysoft(page: Page): Promise<string> {
  await page.goto("https://bot.sannysoft.com/", { waitUntil: "networkidle", timeout: 45000 });
  const r = await page.evaluate(() => {
    const failed = [...document.querySelectorAll("td.failed")].map((td) => {
      const tr = td.closest("tr");
      return tr ? (tr.textContent ?? "").replace(/\s+/g, " ").trim() : "";
    });
    return { passed: document.querySelectorAll("td.passed").length, failed };
  });
  return `sannysoft: ${r.passed} passed, ${r.failed.length} failed${r.failed.length ? " | " + r.failed.join(" | ") : ""}`;
}

async function audit(profile: "legacy" | "current"): Promise<{ failed: number; lines: string[] }> {
  const headless = !flag("--headed");
  const l = await launch(profile, headless, arg("--proxy"));
  const lines: string[] = [];
  try {
    const context = await l.browser.newContext(l.contextOptions);
    const page = await context.newPage();
    await page.goto("about:blank");
    const signals: Signal[] = await probePage(page, { browserVersion: l.browser.version(), timezoneId: l.timezoneId, locale: l.locale });
    for (const s of signals) lines.push(`${s.ok ? "ok  " : s.info ? "info" : "FAIL"}  ${s.id}: ${s.detail}`);
    const bad = failures(signals);
    lines.push(`signals: ${signals.filter((s) => !s.info).length - bad.length} ok, ${bad.length} failed of ${signals.filter((s) => !s.info).length}`);
    if (flag("--external")) {
      for (const read of [readSannysoft]) {
        try {
          lines.push(await read(page));
        } catch (e) {
          lines.push(`${read.name}: not read (${(e as Error).message.split("\n")[0]})`);
        }
      }
    }
    await context.close();
    return { failed: bad.length, lines };
  } finally {
    await l.browser.close();
  }
}

const which = arg("--profile") ?? "both";
for (const p of which === "both" ? (["legacy", "current"] as const) : [which as "legacy" | "current"]) {
  const r = await audit(p);
  console.log(`\n=== profile ${p}, ${flag("--headed") ? "headed" : "headless"} ===`);
  r.lines.forEach((x) => console.log(x));
}
