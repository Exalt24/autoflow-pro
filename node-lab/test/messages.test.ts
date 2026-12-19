import { describe, it, expect } from 'vitest';
import { JobMessage } from '../src/messages.ts';

const good = { id: 'j1', tenant: 'dealer-7', profile: 'default', url: 'https://example.com/listing/1' };

describe('JobMessage', () => {
  it('accepts a well formed job (control)', () => {
    expect(JobMessage.safeParse(good).success).toBe(true);
    expect(JobMessage.safeParse({ ...good, latencyMs: 300 }).success).toBe(true);
  });

  it.each([
    ['missing id', { ...good, id: '' }],
    ['profile with a path in it', { ...good, profile: '../etc' }],
    ['profile in capitals', { ...good, profile: 'Default' }],
    ['a file url', { ...good, url: 'file:///etc/passwd' }],
    ['a javascript url', { ...good, url: 'javascript:alert(1)' }],
    ['not a url', { ...good, url: 'listing one' }],
    ['latency too high', { ...good, latencyMs: 60_000 }],
    ['latency not whole', { ...good, latencyMs: 1.5 }],
  ])('refuses %s', (_name, bad) => {
    expect(JobMessage.safeParse(bad).success).toBe(false);
  });
});
