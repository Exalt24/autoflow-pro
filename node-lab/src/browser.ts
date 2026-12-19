import { chromium, type Browser } from 'playwright-core';
import type { JobMessage, JobResult } from './messages.ts';

// The browser is not started by the agent. systemd keeps one Chromium running under Xvfb with a
// profile directory and a debugging port, and the agent attaches to it over the Chrome DevTools
// Protocol (CDP). Restarting the agent never loses the browser, and restarting the browser
// never loses the profile.
export async function attach(cdpUrl: string, tries = 40, delayMs = 250): Promise<Browser> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await chromium.connectOverCDP(cdpUrl, { timeout: 3000 });
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new Error(`could not attach to ${cdpUrl}: ${(last as Error)?.message ?? last}`);
}

export async function runVisit(browser: Browser, job: JobMessage): Promise<JobResult> {
  const context = browser.contexts()[0];
  if (!context) throw new Error('the persistent browser has no default context');
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send('Network.enable');
    if (job.latencyMs) {
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: job.latencyMs,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
    }
    await page.goto(job.url, { waitUntil: 'load', timeout: 30_000 });
    const title = await page.title();
    const cookies = await page.evaluate(() => document.cookie);
    const version = await (await browser.newBrowserCDPSession()).send('Browser.getVersion');
    const targets = await (await browser.newBrowserCDPSession()).send('Target.getTargets');
    return {
      title,
      finalUrl: page.url(),
      cookies,
      browser: version.product,
      headed: !/Headless/i.test(version.userAgent),
      openTargets: targets.targetInfos.filter((t: { type: string }) => t.type === 'page').length,
      ...(job.latencyMs ? { latencyMs: job.latencyMs } : {}),
    };
  } finally {
    await page.close().catch(() => {});
  }
}
