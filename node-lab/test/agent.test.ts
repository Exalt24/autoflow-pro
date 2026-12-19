import { describe, it, expect } from 'vitest';
import { Ledger } from '../src/ledger.ts';
import { runAgent } from '../src/agent.ts';
import type { JobMessage, JobResult } from '../src/messages.ts';

const msg = (id: string): JobMessage => ({ id, tenant: 't1', profile: 'default', url: 'http://127.0.0.1:8080/' });
const result: JobResult = { title: 't', finalUrl: 'u', cookies: '', browser: 'Chrome/1', headed: true, openTargets: 1 };
const fakeBrowser = () => ({ isConnected: () => true, on: () => {} }) as never;

async function until(cond: () => Promise<boolean>, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

describe('agent loop', () => {
  it('runs every queued job and records the result', async () => {
    const ledger = await Ledger.open();
    await ledger.enqueue(msg('a'));
    await ledger.enqueue(msg('b'));
    const stop = new AbortController();
    const loop = runAgent({ ledger, cdpUrl: 'x', leaseMs: 1000, pollMs: 10, connect: async () => fakeBrowser(), run: async () => result }, stop.signal);
    expect(await until(async () => (await ledger.counts()).done === 2)).toBe(true);
    stop.abort();
    await loop;
    await ledger.close();
  });

  it('re-attaches after a failed job and retries it', async () => {
    const ledger = await Ledger.open();
    await ledger.enqueue(msg('a'));
    let connects = 0;
    let runs = 0;
    const stop = new AbortController();
    const loop = runAgent(
      {
        ledger,
        cdpUrl: 'x',
        leaseMs: 1000,
        pollMs: 10,
        connect: async () => (connects++, fakeBrowser()),
        run: async () => {
          if (++runs === 1) throw new Error('browser went away');
          return result;
        },
      },
      stop.signal,
    );
    expect(await until(async () => (await ledger.counts()).done === 1)).toBe(true);
    stop.abort();
    await loop;
    expect(connects).toBe(2);
    expect((await ledger.get('a'))?.attempts).toBe(2);
    await ledger.close();
  });

  it('does not overwrite a newer lease: a slow worker finishes after its job was taken over', async () => {
    const ledger = await Ledger.open();
    await ledger.enqueue(msg('a'));
    let t = 1000;
    const stop = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const lines: string[] = [];
    const loop = runAgent(
      { ledger, cdpUrl: 'x', leaseMs: 100, pollMs: 10, now: () => t, log: (l) => lines.push(l), connect: async () => fakeBrowser(), run: async () => (await gate, result) },
      stop.signal,
    );
    expect(await until(async () => (await ledger.get('a'))?.state === 'leased')).toBe(true);
    // another worker takes the job after the lease ran out
    const taken = await ledger.claim(t + 500, 100);
    expect(taken?.token).toBe(2);
    release();
    expect(await until(async () => lines.some((l) => l.startsWith('refused'))) ).toBe(true);
    expect((await ledger.get('a'))?.state).toBe('leased');
    stop.abort();
    await loop;
    await ledger.close();
  });
});
