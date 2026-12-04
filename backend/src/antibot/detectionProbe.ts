import type { Page } from "playwright-core";

/**
 * Signals a detection script reads from a page, the way public bot-test pages do.
 * `ok` false means a site could tell this browser from a person's from that signal alone.
 * `info` signals are reported but never fail an audit (a machine with no GPU draws with a software renderer, and nothing here hides that).
 */
export type Signal = { id: string; ok: boolean; info?: boolean; detail: string };

export type ProbeExpectation = {
  /** Full version of the browser that was launched, e.g. "141.0.7390.37" (Browser.version()). */
  browserVersion: string;
  /** The timezone the context was created with. */
  timezoneId: string;
  /** The locale the context was created with. */
  locale: string;
};

type RawReading = {
  webdriver: unknown;
  userAgent: string;
  platform: string;
  languages: string[];
  language: string;
  pluginCount: number;
  hasChromeObject: boolean;
  notificationPermission: string;
  permissionsNotification: string;
  outerWidth: number;
  outerHeight: number;
  innerWidth: number;
  innerHeight: number;
  screenWidth: number;
  screenHeight: number;
  hardwareConcurrency: number;
  timezone: string;
  uaDataBrands: string[] | null;
  webglRenderer: string;
};

/** Runs in the page. Plain data out, no logic, so the judging below can be unit tested with no browser. */
async function readSignals(page: Page): Promise<RawReading> {
  return page.evaluate(async () => {
    const nav = navigator as Navigator & { userAgentData?: { brands: { brand: string }[] } };
    let permissionsNotification = "unavailable";
    try {
      permissionsNotification = (await navigator.permissions.query({ name: "notifications" as PermissionName })).state;
    } catch {
      /* some contexts refuse the query */
    }
    let webglRenderer = "unavailable";
    try {
      const gl = document.createElement("canvas").getContext("webgl");
      const ext = gl?.getExtension("WEBGL_debug_renderer_info");
      if (gl && ext) webglRenderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL));
    } catch {
      /* no WebGL */
    }
    return {
      webdriver: nav.webdriver,
      userAgent: nav.userAgent,
      platform: nav.platform,
      languages: [...nav.languages],
      language: nav.language,
      pluginCount: nav.plugins.length,
      hasChromeObject: typeof (window as unknown as { chrome?: unknown }).chrome === "object",
      notificationPermission: typeof Notification === "undefined" ? "unavailable" : Notification.permission,
      permissionsNotification,
      outerWidth: window.outerWidth,
      outerHeight: window.outerHeight,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      screenWidth: screen.width,
      screenHeight: screen.height,
      hardwareConcurrency: nav.hardwareConcurrency,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      uaDataBrands: nav.userAgentData ? nav.userAgentData.brands.map((b) => b.brand) : null,
      webglRenderer,
    };
  });
}

const majorOf = (version: string): string => version.split(".")[0];

/** Pure: turns raw readings into pass or fail per signal. */
export function judgeSignals(raw: RawReading, expected: ProbeExpectation): Signal[] {
  const uaMajor = /Chrome\/(\d+)/.exec(raw.userAgent)?.[1] ?? "none";
  const uaPlatform = /Windows/.test(raw.userAgent) ? "Win" : /Macintosh/.test(raw.userAgent) ? "Mac" : /Linux/.test(raw.userAgent) ? "Linux" : "unknown";
  const notificationsMismatch = raw.notificationPermission === "denied" && raw.permissionsNotification === "prompt";
  return [
    { id: "webdriver", ok: raw.webdriver !== true, detail: `navigator.webdriver is ${String(raw.webdriver)}` },
    { id: "headless-ua", ok: !/Headless/i.test(raw.userAgent), detail: raw.userAgent },
    {
      id: "ua-matches-browser",
      ok: uaMajor === majorOf(expected.browserVersion),
      detail: `user agent says Chrome ${uaMajor}, the browser is ${majorOf(expected.browserVersion)}`,
    },
    {
      id: "ua-platform-matches-navigator",
      ok: raw.platform.startsWith(uaPlatform),
      detail: `user agent says ${uaPlatform}, navigator.platform is ${raw.platform}`,
    },
    {
      id: "ua-data-brands",
      ok: raw.uaDataBrands === null || !raw.uaDataBrands.some((b) => /Headless/i.test(b)),
      detail: `userAgentData brands: ${raw.uaDataBrands ? raw.uaDataBrands.join(", ") : "not exposed"}`,
    },
    { id: "languages", ok: raw.languages.length > 0 && raw.languages[0] === raw.language, detail: `${raw.language} of [${raw.languages.join(", ")}]` },
    { id: "locale", ok: (raw.language ?? "").toLowerCase().startsWith(expected.locale.toLowerCase().slice(0, 2)), detail: `${raw.language} against ${expected.locale}` },
    { id: "plugins", ok: raw.pluginCount > 0, detail: `${raw.pluginCount} plugins` },
    { id: "chrome-object", ok: raw.hasChromeObject, detail: raw.hasChromeObject ? "window.chrome present" : "window.chrome missing" },
    {
      id: "notification-permission",
      ok: !notificationsMismatch,
      detail: `Notification.permission ${raw.notificationPermission}, permissions.query ${raw.permissionsNotification}`,
    },
    { id: "window-size", ok: raw.outerWidth > 0 && raw.outerHeight > 0 && raw.outerWidth >= raw.innerWidth, detail: `outer ${raw.outerWidth}x${raw.outerHeight}, inner ${raw.innerWidth}x${raw.innerHeight}` },
    { id: "screen-size", ok: raw.screenWidth >= raw.innerWidth && raw.screenHeight >= raw.innerHeight, detail: `screen ${raw.screenWidth}x${raw.screenHeight}, inner ${raw.innerWidth}x${raw.innerHeight}` },
    { id: "cores", ok: raw.hardwareConcurrency >= 2, detail: `${raw.hardwareConcurrency} logical cores` },
    { id: "timezone", ok: raw.timezone === expected.timezoneId, detail: `${raw.timezone} against ${expected.timezoneId}` },
    { id: "webgl-renderer", ok: true, info: true, detail: raw.webglRenderer },
  ];
}

export async function probePage(page: Page, expected: ProbeExpectation): Promise<Signal[]> {
  return judgeSignals(await readSignals(page), expected);
}

export const failures = (signals: Signal[]): Signal[] => signals.filter((s) => !s.ok && !s.info);

export type { RawReading };
