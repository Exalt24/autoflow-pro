import type { Browser } from 'playwright-core';
import type { Ledger } from './ledger.ts';
import { attach, runVisit } from './browser.ts';

export interface AgentOptions {
  ledger: Ledger;
  cdpUrl: string;
  leaseMs: number;
  pollMs?: number;
  log?: (line: string) => void;
  // injectable for tests
  run?: typeof runVisit;
  connect?: typeof attach;
  now?: () => number;
}

// Takes one job at a time from the ledger, runs it in the persistent browser and writes the
// outcome back with the fencing token it was leased under. A browser that went away is
// re-attached before the next job; a job that throws goes back to pending until it has used
// its attempts.
export async function runAgent(opts: AgentOptions, stop: AbortSignal) {
  const { ledger, cdpUrl, leaseMs, pollMs = 200, log = () => {} } = opts;
  const run = opts.run ?? runVisit;
  const connect = opts.connect ?? attach;
  const now = opts.now ?? Date.now;
  let browser: Browser | null = null;

  const drop = () => {
    browser = null;
  };

  while (!stop.aborted) {
    const job = await ledger.claim(now(), leaseMs);
    if (!job) {
      await new Promise((r) => setTimeout(r, pollMs));
      continue;
    }
    log(`claimed ${job.id} attempt ${job.attempts} token ${job.token}`);
    try {
      if (!browser || !browser.isConnected()) {
        browser = await connect(cdpUrl);
        browser.on('disconnected', drop);
        log('attached to the persistent browser');
      }
      const result = await run(browser, job.payload);
      const ok = await ledger.complete(job.id, job.token, result);
      log(ok ? `done ${job.id}` : `refused: ${job.id} was taken by a newer lease`);
    } catch (e) {
      const ok = await ledger.fail(job.id, job.token, (e as Error).message.slice(0, 300));
      log(`failed ${job.id}: ${(e as Error).message.slice(0, 120)}${ok ? '' : ' (lease already lost)'}`);
      drop();
    }
  }
}
