// Where a workflow's browser may go. A workflow author chooses the URLs, so without a check a navigate step is a
// request the worker makes from inside our network: the cloud metadata address, Redis, a database admin page,
// a file on the worker's disk. The policy is deny by default for anything that is not a public http or https address.
import { BlockList, isIP } from "node:net";
import { lookup } from "node:dns/promises";
import type { APIResponse, BrowserContext } from "playwright-core";

export type Resolve = (host: string) => Promise<string[]>;
export type Verdict = { ok: true } | { ok: false; reason: string };

export interface UrlPolicyOptions {
  /** `host` or `host:port` entries that may be reached although they are not public, for a self hosted intranet. */
  allow?: string[];
  resolve?: Resolve;
  /** How long one host's addresses are remembered. A page loads many sub requests from few hosts. */
  cacheMs?: number;
  now?: () => number;
}

type Range = [label: string, base: string, prefix: number, family: "ipv4" | "ipv6"];

const NON_PUBLIC: Range[] = [
  ["this network 0.0.0.0/8", "0.0.0.0", 8, "ipv4"],
  ["private 10.0.0.0/8", "10.0.0.0", 8, "ipv4"],
  ["carrier grade NAT 100.64.0.0/10", "100.64.0.0", 10, "ipv4"],
  ["loopback 127.0.0.0/8", "127.0.0.0", 8, "ipv4"],
  ["link local and cloud metadata 169.254.0.0/16", "169.254.0.0", 16, "ipv4"],
  ["private 172.16.0.0/12", "172.16.0.0", 12, "ipv4"],
  ["protocol assignments 192.0.0.0/24", "192.0.0.0", 24, "ipv4"],
  ["documentation 192.0.2.0/24", "192.0.2.0", 24, "ipv4"],
  ["private 192.168.0.0/16", "192.168.0.0", 16, "ipv4"],
  ["benchmarking 198.18.0.0/15", "198.18.0.0", 15, "ipv4"],
  ["documentation 198.51.100.0/24", "198.51.100.0", 24, "ipv4"],
  ["documentation 203.0.113.0/24", "203.0.113.0", 24, "ipv4"],
  ["multicast 224.0.0.0/4", "224.0.0.0", 4, "ipv4"],
  ["reserved 240.0.0.0/4", "240.0.0.0", 4, "ipv4"],
  ["unspecified ::/128", "::", 128, "ipv6"],
  ["loopback ::1/128", "::1", 128, "ipv6"],
  ["NAT64 64:ff9b::/96", "64:ff9b::", 96, "ipv6"],
  ["documentation 2001:db8::/32", "2001:db8::", 32, "ipv6"],
  ["unique local fc00::/7", "fc00::", 7, "ipv6"],
  ["link local fe80::/10", "fe80::", 10, "ipv6"],
  ["site local fec0::/10", "fec0::", 10, "ipv6"],
  ["multicast ff00::/8", "ff00::", 8, "ipv6"],
];

const RANGES = NON_PUBLIC.map(([label, base, prefix, family]) => {
  const list = new BlockList();
  list.addSubnet(base, prefix, family);
  return { label, list };
});

/** The first non public range this address falls in, or null for a public address. */
export function nonPublicRange(ip: string): string | null {
  const family = isIP(ip) === 6 ? "ipv6" : "ipv4";
  // BlockList reads an IPv4 mapped IPv6 address (::ffff:127.0.0.1) as the IPv4 address it wraps.
  for (const r of RANGES) if (r.list.check(ip, family)) return r.label;
  return null;
}

async function systemResolve(host: string): Promise<string[]> {
  const found = await lookup(host, { all: true, verbatim: true });
  return found.map((a) => a.address);
}

/** An allow entry is `host`, `host:port`, `[v6]` or `[v6]:port`. An IPv6 host is written the way the URL parser prints it. */
function normaliseAllow(entry: string): string {
  const e = entry.trim().toLowerCase();
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(e);
  if (!v6) return e;
  let host = v6[1];
  try {
    host = new URL(`http://[${v6[1]}]/`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    // keep the text as written; it will simply never match
  }
  return v6[2] ? `[${host}]:${v6[2]}` : host;
}

export class UrlPolicy {
  private allow: Set<string>;
  private resolve: Resolve;
  private cacheMs: number;
  private now: () => number;
  private cache = new Map<string, { until: number; addresses: string[] }>();

  constructor(opts: UrlPolicyOptions = {}) {
    this.allow = new Set((opts.allow ?? []).map(normaliseAllow).filter(Boolean));
    this.resolve = opts.resolve ?? systemResolve;
    this.cacheMs = opts.cacheMs ?? 30_000;
    this.now = opts.now ?? Date.now;
  }

  /** ALLOW_PRIVATE_NAVIGATION is a comma separated list of host or host:port entries; unset means nothing private is reachable. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): UrlPolicy {
    return new UrlPolicy({ allow: (env.ALLOW_PRIVATE_NAVIGATION ?? "").split(",") });
  }

  async decide(raw: string): Promise<Verdict> {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return { ok: false, reason: "not a valid URL" };
    }
    // A data: page carries its own content and makes no request itself; every request it then makes is checked.
    if (url.protocol === "data:" || raw === "about:blank") return { ok: true };
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { ok: false, reason: `the ${url.protocol} scheme is not allowed, only http and https` };
    }
    // The URL parser has already turned 2130706433, 0x7f.1 and 0177.0.0.1 into 127.0.0.1.
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (!host) return { ok: false, reason: "no host" };
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    const hostPort = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
    if (this.allow.has(host) || this.allow.has(hostPort)) return { ok: true };
    if (host === "localhost" || host.endsWith(".localhost")) return { ok: false, reason: "localhost is not reachable" };

    let addresses: string[];
    if (isIP(host)) {
      addresses = [host];
    } else {
      const hit = this.cache.get(host);
      if (hit && hit.until > this.now()) {
        addresses = hit.addresses;
      } else {
        try {
          addresses = await this.resolve(host);
        } catch {
          return { ok: false, reason: `${host} does not resolve` };
        }
        this.cache.set(host, { until: this.now() + this.cacheMs, addresses });
      }
    }
    if (addresses.length === 0) return { ok: false, reason: `${host} does not resolve` };
    // Every address counts: a name with one public and one private record is refused, since the browser may pick either.
    for (const address of addresses) {
      const range = nonPublicRange(address);
      if (range) return { ok: false, reason: `${host} is ${address}, in ${range}` };
    }
    return { ok: true };
  }
}

/**
 * Every request the page makes goes through the policy: each hop of a redirect, every sub request (an image, a
 * script, fetch from execute_js) and WebSocket connections. A public page cannot point the browser at the inside
 * once it has loaded.
 */
export async function installNavigationGuard(
  context: BrowserContext,
  policy: UrlPolicy,
  onBlocked?: (url: string, reason: string) => void,
): Promise<void> {
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    const verdict = await policy.decide(url);
    if (!verdict.ok) {
      onBlocked?.(url, verdict.reason);
      await route.abort("blockedbyclient");
      return;
    }
    // route.continue() would let the browser follow a redirect on its own, without asking again, so the request is
    // made here with redirects off and the Location header is judged before the browser is allowed to follow it.
    let response: APIResponse;
    try {
      response = await route.fetch({ maxRedirects: 0 });
    } catch {
      await route.abort("failed");
      return;
    }
    const location = response.status() >= 300 && response.status() < 400 ? response.headers()["location"] : undefined;
    if (location) {
      let target: string | null = null;
      try {
        target = new URL(location, url).href;
      } catch {
        // an unreadable Location is refused below
      }
      const next = target ? await policy.decide(target) : ({ ok: false, reason: "unreadable redirect target" } as Verdict);
      if (!next.ok) {
        onBlocked?.(target ?? location, `redirect from ${url}: ${next.reason}`);
        await route.abort("blockedbyclient");
        return;
      }
    }
    await route.fulfill({ response });
  });
  await context.routeWebSocket(/.*/, async (ws) => {
    const verdict = await policy.decide(ws.url().replace(/^ws/, "http"));
    if (verdict.ok) {
      ws.connectToServer();
      return;
    }
    onBlocked?.(ws.url(), verdict.reason);
    await ws.close({ code: 1008, reason: "blocked by the URL policy" });
  });
}
