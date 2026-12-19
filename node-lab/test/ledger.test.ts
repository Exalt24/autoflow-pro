import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger, MAX_ATTEMPTS } from '../src/ledger.ts';
import type { JobMessage } from '../src/messages.ts';

const msg = (id: string): JobMessage => ({ id, tenant: 't1', profile: 'default', url: 'http://127.0.0.1:8080/' });
const open: Ledger[] = [];
const dirs: string[] = [];
const mk = async (dir?: string) => {
  const l = await Ledger.open(dir);
  open.push(l);
  return l;
};
afterEach(async () => {
  while (open.length) await open.pop()!.close().catch(() => {});
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('enqueue', () => {
  it('accepts a job once and ignores a second delivery of the same id', async () => {
    const l = await mk();
    expect(await l.enqueue(msg('a'))).toBe(true);
    expect(await l.enqueue(msg('a'))).toBe(false);
    expect((await l.counts()).pending).toBe(1);
  });
});

describe('claim', () => {
  it('hands out the oldest pending job first (control: a second claim gets the next one)', async () => {
    const l = await mk();
    await l.enqueue(msg('a'));
    await l.enqueue(msg('b'));
    const first = await l.claim(1000, 500);
    const second = await l.claim(1000, 500);
    expect(first?.id).toBe('a');
    expect(second?.id).toBe('b');
    expect(await l.claim(1000, 500)).toBeNull();
  });

  it('does not hand out a job whose lease is still running', async () => {
    const l = await mk();
    await l.enqueue(msg('a'));
    await l.claim(1000, 500);
    expect(await l.claim(1400, 500)).toBeNull();
  });

  it('hands a job out again once its lease has expired, with a higher fencing token', async () => {
    const l = await mk();
    await l.enqueue(msg('a'));
    const one = await l.claim(1000, 500);
    const two = await l.claim(1501, 500);
    expect(two?.id).toBe('a');
    expect(two!.token).toBeGreaterThan(one!.token);
    expect(two!.attempts).toBe(2);
  });
});

describe('complete and fail', () => {
  it('finishes a job for the holder of the current token', async () => {
    const l = await mk();
    await l.enqueue(msg('a'));
    const j = await l.claim(1000, 500);
    expect(await l.complete('a', j!.token, { title: 'x' })).toBe(true);
    expect((await l.get('a'))?.state).toBe('done');
    expect((await l.get('a'))?.result).toEqual({ title: 'x' });
  });

  it('refuses a stale worker: its token is older than the one that took the job over', async () => {
    const l = await mk();
    await l.enqueue(msg('a'));
    const stale = await l.claim(1000, 500);
    const fresh = await l.claim(1501, 500);
    expect(await l.complete('a', stale!.token, { title: 'late' })).toBe(false);
    expect((await l.get('a'))?.state).toBe('leased');
    expect(await l.complete('a', fresh!.token, { title: 'ok' })).toBe(true);
    expect((await l.get('a'))?.result).toEqual({ title: 'ok' });
  });

  it('refuses a failure report from a stale worker and from a job that is not leased', async () => {
    const l = await mk();
    await l.enqueue(msg('a'));
    const stale = await l.claim(1000, 500);
    const fresh = await l.claim(1501, 500);
    expect(await l.fail('a', stale!.token, 'late')).toBe(false);
    expect((await l.get('a'))?.state).toBe('leased');
    expect(await l.complete('a', fresh!.token, { ok: true })).toBe(true);
    expect(await l.fail('a', fresh!.token, 'after done')).toBe(false);
    expect((await l.get('a'))?.state).toBe('done');
  });

  it('puts a failed job back to pending, then parks it as dead after the last attempt', async () => {
    const l = await mk();
    await l.enqueue(msg('a'));
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      const j = await l.claim(1000 * i, 500);
      expect(j?.attempts).toBe(i);
      await l.fail('a', j!.token, `boom ${i}`);
      expect((await l.get('a'))?.state).toBe(i < MAX_ATTEMPTS ? 'pending' : 'dead');
    }
    expect(await l.claim(99_000, 500)).toBeNull();
  });

  it('parks a job as dead when its lease expires after the last attempt', async () => {
    const l = await mk();
    await l.enqueue(msg('a'));
    for (let i = 1; i <= MAX_ATTEMPTS; i++) await l.claim(i * 1000, 500);
    expect(await l.claim(10_000, 500)).toBeNull();
    expect((await l.get('a'))?.state).toBe('dead');
  });
});

describe('durability', () => {
  it('keeps pending and leased jobs across a close and reopen of the same directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
    dirs.push(dir);
    const a = await Ledger.open(dir);
    await a.enqueue(msg('p'));
    await a.enqueue(msg('l'));
    await a.enqueue(msg('d'));
    const d = await a.claim(1000, 500); // p
    await a.complete(d!.id, d!.token, { ok: true });
    await a.claim(1000, 500); // l, leased and never finished: the crash
    await a.close();

    const b = await mk(dir);
    expect(await b.counts()).toEqual({ pending: 1, leased: 1, done: 1, dead: 0 });
    // the leased job comes back after its lease runs out, the pending one is untouched
    const next = await b.claim(1200, 500);
    expect(next?.id).toBe('d');
    const recovered = await b.claim(1600, 500);
    expect(recovered?.id).toBe('l');
    expect(recovered?.attempts).toBe(2);
  });
});
