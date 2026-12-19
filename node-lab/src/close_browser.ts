import { chromium } from 'playwright-core';

// Run by systemd as ExecStop for chromium.service. Chromium writes new cookies to the profile
// on a timer and on a clean exit. systemd sends SIGTERM to whatever is left the moment ExecStop
// returns, and that lost a cookie that was seconds old, so this asks Chromium to close over the
// DevTools Protocol and then waits until the debugging port stops answering.
const cdpUrl = process.env.CDP_URL ?? 'http://127.0.0.1:9222';

async function answers(): Promise<boolean> {
  try {
    const r = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(500) });
    return r.ok;
  } catch {
    return false;
  }
}

try {
  const browser = await chromium.connectOverCDP(cdpUrl, { timeout: 3000 });
  const session = await browser.newBrowserCDPSession();
  await session.send('Browser.close').catch(() => {});
} catch {
  // nothing is listening: the browser is already gone, which is what a stop wants
}
const deadline = Date.now() + 15_000;
while (Date.now() < deadline && (await answers())) {
  await new Promise((r) => setTimeout(r, 100));
}
// the port closes before the process finishes writing, so give the profile a moment more
await new Promise((r) => setTimeout(r, 1000));
process.exit(0);
