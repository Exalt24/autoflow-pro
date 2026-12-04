import type { BrowserContextOptions, LaunchOptions } from "playwright-core";

/**
 * One browser identity whose parts agree with each other and with the machine it runs on.
 *
 * What a site checks is not any one value but whether they fit together: the user agent against the real browser build,
 * the platform against the user agent, the language against the Accept-Language header, the timezone against where the
 * request seems to come from. The earlier code gave every run the same hard-coded Chrome 120 user agent whatever
 * Chromium was installed, which is a mismatch a detection script reads in one line (see tests/antibot-audit.ts for the measurement).
 *
 * It does not claim a different operating system from the one it runs on, and it does nothing about a CAPTCHA.
 */

export type Region = { id: string; locale: string; timezoneId: string; acceptLanguage: string };

/** Pick the region of the proxy's exit address, so the clock and language fit where the request seems to come from. */
export const REGIONS: Region[] = [
  { id: "us-east", locale: "en-US", timezoneId: "America/New_York", acceptLanguage: "en-US,en;q=0.9" },
  { id: "us-west", locale: "en-US", timezoneId: "America/Los_Angeles", acceptLanguage: "en-US,en;q=0.9" },
  { id: "uk", locale: "en-GB", timezoneId: "Europe/London", acceptLanguage: "en-GB,en;q=0.9" },
  { id: "de", locale: "de-DE", timezoneId: "Europe/Berlin", acceptLanguage: "de-DE,de;q=0.9,en;q=0.8" },
  { id: "ch", locale: "de-CH", timezoneId: "Europe/Zurich", acceptLanguage: "de-CH,de;q=0.9,en;q=0.8" },
  { id: "ph", locale: "en-PH", timezoneId: "Asia/Manila", acceptLanguage: "en-PH,en;q=0.9" },
];

/** Common desktop window sizes; a run picks one, so a hundred sessions are not a hundred identical screens. */
export const VIEWPORTS = [
  { width: 1920, height: 1080 },
  { width: 1536, height: 864 },
  { width: 1440, height: 900 },
  { width: 1366, height: 768 },
  { width: 1280, height: 800 },
  { width: 1600, height: 900 },
];

export type Profile = {
  contextOptions: BrowserContextOptions;
  userAgent: string;
  locale: string;
  timezoneId: string;
  region: string;
};

export type ProfileInput = {
  /** Browser.version() of the Chromium that will run it. */
  browserVersion: string;
  seed: number;
  region?: string;
  /** Defaults to the machine this runs on. A test passes one to check the user agent text. */
  hostPlatform?: NodeJS.Platform;
};

/** Small seeded generator so a test can ask for the same profile twice. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function osToken(host: NodeJS.Platform): string {
  if (host === "win32") return "Windows NT 10.0; Win64; x64";
  if (host === "darwin") return "Macintosh; Intel Mac OS X 10_15_7";
  return "X11; Linux x86_64";
}

export function userAgentFor(browserVersion: string, host: NodeJS.Platform): string {
  const major = browserVersion.split(".")[0];
  if (!/^\d+$/.test(major)) throw new Error(`not a browser version: ${browserVersion}`);
  // Chrome reports only the major version in its user agent string; the rest is zeros.
  return `Mozilla/5.0 (${osToken(host)}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export function buildProfile(input: ProfileInput): Profile {
  const rng = mulberry32(input.seed);
  const region = REGIONS.find((r) => r.id === input.region) ?? REGIONS[Math.floor(rng() * REGIONS.length)];
  if (input.region && region.id !== input.region) throw new Error(`unknown region ${input.region}`);
  const viewport = VIEWPORTS[Math.floor(rng() * VIEWPORTS.length)];
  const userAgent = userAgentFor(input.browserVersion, input.hostPlatform ?? process.platform);
  return {
    userAgent,
    locale: region.locale,
    timezoneId: region.timezoneId,
    region: region.id,
    contextOptions: {
      userAgent,
      viewport,
      screen: { width: Math.max(viewport.width, 1920), height: Math.max(viewport.height, 1080) },
      locale: region.locale,
      timezoneId: region.timezoneId,
      extraHTTPHeaders: { "Accept-Language": region.acceptLanguage },
      deviceScaleFactor: 1,
      colorScheme: "light",
    },
  };
}

/**
 * Launch flags. The old list also switched off site isolation and the GPU; both make a browser behave unlike a normal one
 * and neither is needed, so they are gone. `--no-sandbox` stays only where it is needed: a container that runs as root.
 */
export function launchOptionsFor(proxy?: { server: string; username?: string; password?: string }): LaunchOptions {
  const inContainer = process.platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0;
  return {
    headless: true,
    // The new headless mode of the full Chromium build. The default headless shell has no window.chrome and no plugins,
    // which two lines of a detection script find (measured in docs/test-runs/2026-12-05-antibot-audit.txt).
    channel: "chromium",
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-dev-shm-usage",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      ...(inContainer ? ["--no-sandbox"] : []),
    ],
    ...(proxy ? { proxy } : {}),
  };
}
