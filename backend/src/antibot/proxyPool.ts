/**
 * A pool of outgoing proxies for browser sessions.
 *
 * - One session keeps one proxy for its whole life (sticky), so a site never sees a login on one address and the next click from another.
 * - A new session gets the next proxy in turn, so load spreads and no address carries everything.
 * - A proxy that failed sits out a cool-down. When every proxy is cooling down the pool throws; it never falls back to a direct connection,
 *   because a direct connection would show the machine's own address.
 */

export class NoProxyAvailable extends Error {
  constructor() {
    super("every proxy is cooling down after a failure; refusing a direct connection");
    this.name = "NoProxyAvailable";
  }
}

export type PoolOptions = {
  /** How long a failed proxy is skipped. */
  cooldownMs?: number;
  /** A proxy that fails this many times in a row is dropped until `reset`. */
  maxConsecutiveFailures?: number;
  now?: () => number;
};

export type ProxyStats = { proxy: string; assigned: number; failures: number; consecutiveFailures: number; coolingUntil: number; dropped: boolean };

const ALLOWED = new Set(["http:", "https:", "socks5:"]);

/** Chromium cannot send a username and password to a SOCKS5 proxy (it ignores them), so that combination is refused here instead of failing silently. */
export function parseProxyUrl(raw: string): { server: string; username?: string; password?: string } {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error(`not a proxy address: ${raw}`);
  }
  if (!ALLOWED.has(u.protocol)) throw new Error(`proxy scheme ${u.protocol} is not supported (use http, https or socks5)`);
  if (!u.hostname || !u.port) throw new Error(`proxy address needs a host and a port: ${raw}`);
  const username = decodeURIComponent(u.username);
  const password = decodeURIComponent(u.password);
  if (u.protocol === "socks5:" && (username || password)) {
    throw new Error("Chromium does not support a username and password on a SOCKS5 proxy; use an http proxy with credentials or a SOCKS5 proxy that allows the machine's address");
  }
  return { server: `${u.protocol}//${u.hostname}:${u.port}`, ...(username ? { username } : {}), ...(password ? { password } : {}) };
}

/** `PROXY_LIST` is comma or newline separated. Blank entries and duplicates are dropped; a bad entry throws. */
export function parseProxyList(text: string | undefined): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  for (const part of text.split(/[\n,]/)) {
    const p = part.trim();
    if (!p) continue;
    parseProxyUrl(p);
    seen.add(p);
  }
  return [...seen];
}

export class ProxyPool {
  private readonly cooldownMs: number;
  private readonly maxFailures: number;
  private readonly now: () => number;
  private cursor = 0;
  private readonly sessions = new Map<string, string>();
  private readonly state = new Map<string, ProxyStats>();

  constructor(
    private readonly proxies: string[],
    opts: PoolOptions = {}
  ) {
    if (proxies.length === 0) throw new Error("a pool needs at least one proxy");
    this.cooldownMs = opts.cooldownMs ?? 300_000;
    this.maxFailures = opts.maxConsecutiveFailures ?? 5;
    this.now = opts.now ?? Date.now;
    for (const p of proxies) {
      parseProxyUrl(p);
      this.state.set(p, { proxy: p, assigned: 0, failures: 0, consecutiveFailures: 0, coolingUntil: 0, dropped: false });
    }
  }

  private usable(p: string): boolean {
    const s = this.state.get(p)!;
    return !s.dropped && s.coolingUntil <= this.now();
  }

  /** The proxy for a session: the one it already has while that one is healthy, otherwise the next healthy one in turn. */
  assign(sessionKey: string): string {
    const held = this.sessions.get(sessionKey);
    if (held && this.usable(held)) return held;
    for (let i = 0; i < this.proxies.length; i++) {
      const p = this.proxies[this.cursor % this.proxies.length];
      this.cursor++;
      if (this.usable(p)) {
        this.sessions.set(sessionKey, p);
        this.state.get(p)!.assigned++;
        return p;
      }
    }
    throw new NoProxyAvailable();
  }

  fail(proxy: string): void {
    const s = this.state.get(proxy);
    if (!s) return;
    s.failures++;
    s.consecutiveFailures++;
    s.coolingUntil = this.now() + this.cooldownMs;
    if (s.consecutiveFailures >= this.maxFailures) s.dropped = true;
  }

  succeed(proxy: string): void {
    const s = this.state.get(proxy);
    if (s) s.consecutiveFailures = 0;
  }

  release(sessionKey: string): void {
    this.sessions.delete(sessionKey);
  }

  reset(proxy: string): void {
    const s = this.state.get(proxy);
    if (s) Object.assign(s, { consecutiveFailures: 0, coolingUntil: 0, dropped: false });
  }

  stats(): ProxyStats[] {
    return [...this.state.values()].map((s) => ({ ...s }));
  }
}

/** The error text Chromium gives when the proxy, not the site, is what failed. */
export const isProxyFailure = (message: string): boolean => /ERR_PROXY|ERR_TUNNEL_CONNECTION_FAILED|ERR_SOCKS_CONNECTION|ERR_NO_SUPPORTED_PROXIES/.test(message);
