// LIFESPAN: permanent
// The embeddable run-status view: signed-token single sign-on, an iframe that talks by postMessage, and a web component
// with its own shadow root. API checks run in process; browser checks run in real Chromium against three origins on
// loopback (the partner portal on localhost, this API on 127.0.0.1, an attacker page on 127.0.0.2), so every
// cross-origin rule in play is the browser's own. Nothing leaves the machine.
// Needs the full Chromium: npx playwright-core install chromium
// Run: npm run test:embed
import http from "node:http";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import { SignJWT } from "jose";
import { chromium, type Browser, type Frame, type Page } from "playwright-core";
import { createEmbedAuth, signPartnerToken, MemoryJtiStore, EmbedAuthError, PARTNER_AUDIENCE } from "../src/embed/embedAuth.js";
import { registerEmbedRoutes, type RunStatus } from "../src/embed/embedRoutes.js";

let passed = 0;
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) passed++;
  else failed++;
  if (!ok) console.log(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`);
};

const SECRET = "partner-acme-secret-0123456789abcdef0123456789";
const SESSION_SECRET = "autoflow-session-secret-0123456789abcdef012";
const assetsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "embed", "public");
const listen = (srv: http.Server) => new Promise<number>((r) => srv.listen(0, "127.0.0.1", () => r((srv.address() as { port: number }).port)));

// ---- ports first, so origins are known when the config is built
const probe = async () => {
  const s = http.createServer();
  const p = await listen(s);
  await new Promise((r) => s.close(r));
  return p;
};
const [P_PARTNER, P_API, P_ATTACKER] = [await probe(), await probe(), await probe()];
const PARTNER_ORIGIN = `http://localhost:${P_PARTNER}`;
const API_ORIGIN = `http://127.0.0.1:${P_API}`;
const ATTACKER_ORIGIN = `http://127.0.0.2:${P_ATTACKER}`;

let clock = Math.floor(Date.now() / 1000);
const runs: Record<string, RunStatus> = {
  "wf-100": { workflowId: "wf-100", name: "Nightly price check", status: "running", stepsDone: 2, stepsTotal: 5, updatedAt: "now" },
  "wf-secret": { workflowId: "wf-secret", name: "Another customer's run", status: "succeeded", stepsDone: 9, stepsTotal: 9, updatedAt: "now" },
};
const buildApp = async (over: { partners?: Record<string, { secret: string; origins: string[] }>; now?: () => number } = {}) => {
  const auth = createEmbedAuth({
    partners: over.partners ?? { acme: { secret: SECRET, origins: [PARTNER_ORIGIN] } },
    sessionSecret: SESSION_SECRET,
    now: over.now,
  });
  const app = Fastify();
  registerEmbedRoutes(app, { auth, publicOrigin: API_ORIGIN, assetsDir, getStatus: async (id) => runs[id] ?? null });
  await app.ready();
  return { app, auth };
};
const tokenFor = (wf: string, over: Partial<Parameters<typeof signPartnerToken>[0]> = {}) =>
  signPartnerToken({ partnerId: "acme", secret: SECRET, subject: "portal-user-7", workflowId: wf, ...over });
const post = (app: FastifyInstance, token: string, origin?: string) =>
  app.inject({ method: "POST", url: "/embed/session", headers: { "content-type": "application/json", ...(origin ? { origin } : {}) }, payload: { token } });

// ================= A. token exchange, one fault at a time, each beside a positive control =================
{
  const { app } = await buildApp();
  const t = await tokenFor("wf-100");
  const ok = await post(app, t);
  check("A0 a signed token is exchanged for a session (positive control)", ok.statusCode === 200 && typeof ok.json().session === "string");
  const session = ok.json().session as string;
  const status = await app.inject({ method: "GET", url: "/embed/run-status", headers: { authorization: `Bearer ${session}` } });
  check("A1 the session reads its own run", status.statusCode === 200 && status.json().name === "Nightly price check");
  check("A2 the same token again is refused (single use)", (await post(app, t)).statusCode === 401);
  const other = await app.inject({ method: "GET", url: "/embed/run-status?workflow=wf-secret&workflowId=wf-secret", headers: { authorization: `Bearer ${session}` } });
  check("A3 asking for another workflow in the query changes nothing: the run comes from the session", other.json().workflowId === "wf-100");
  check("A4 no session, a garbled one and a partner token used as a session are all 401", (await app.inject({ method: "GET", url: "/embed/run-status" })).statusCode === 401 &&
    (await app.inject({ method: "GET", url: "/embed/run-status", headers: { authorization: "Bearer abc" } })).statusCode === 401 &&
    (await app.inject({ method: "GET", url: "/embed/run-status", headers: { authorization: `Bearer ${await tokenFor("wf-100")}` } })).statusCode === 401);
  check("A5 token signed with another secret", (await post(app, await tokenFor("wf-100", { secret: "x".repeat(40) }))).statusCode === 401);
  check("A6 unknown partner id in kid", (await post(app, await tokenFor("wf-100", { partnerId: "nobody" }))).statusCode === 401);
  check("A7 a kid that is an object property name", (await post(app, await tokenFor("wf-100", { partnerId: "constructor" }))).statusCode === 401 && (await post(app, await tokenFor("wf-100", { partnerId: "__proto__" }))).statusCode === 401);
  check("A8 expired token", (await post(app, await tokenFor("wf-100", { now: clock - 1000 }))).statusCode === 401);
  check("A9 token that lives ten minutes", (await post(app, await tokenFor("wf-100", { ttlSec: 600 }))).statusCode === 401);
  check("A10 token that lives exactly five minutes is fine", (await post(app, await tokenFor("wf-100", { ttlSec: 300 }))).statusCode === 200);
  check("A11 token issued in the future", (await post(app, await tokenFor("wf-100", { now: clock + 3600 }))).statusCode === 401);
  const wrongAud = await new SignJWT({ wf: "wf-100" }).setProtectedHeader({ alg: "HS256", kid: "acme" }).setIssuer("acme").setAudience("somebody-else").setSubject("u").setJti("j1").setIssuedAt(clock).setExpirationTime(clock + 60).sign(new TextEncoder().encode(SECRET));
  check("A12 wrong audience", (await post(app, wrongAud)).statusCode === 401);
  const wrongIss = await new SignJWT({ wf: "wf-100" }).setProtectedHeader({ alg: "HS256", kid: "acme" }).setIssuer("other").setAudience(PARTNER_AUDIENCE).setSubject("u").setJti("j2").setIssuedAt(clock).setExpirationTime(clock + 60).sign(new TextEncoder().encode(SECRET));
  check("A13 issuer that is not the kid", (await post(app, wrongIss)).statusCode === 401);
  const noWf = await new SignJWT({}).setProtectedHeader({ alg: "HS256", kid: "acme" }).setIssuer("acme").setAudience(PARTNER_AUDIENCE).setSubject("u").setJti("j3").setIssuedAt(clock).setExpirationTime(clock + 60).sign(new TextEncoder().encode(SECRET));
  check("A14 no workflow claim", (await post(app, noWf)).statusCode === 401);
  const emptyWf = await new SignJWT({ wf: "" }).setProtectedHeader({ alg: "HS256", kid: "acme" }).setIssuer("acme").setAudience(PARTNER_AUDIENCE).setSubject("u").setJti("j3b").setIssuedAt(clock).setExpirationTime(clock + 60).sign(new TextEncoder().encode(SECRET));
  check("A14b an empty workflow claim", (await post(app, emptyWf)).statusCode === 401);
  const emptySub = await new SignJWT({ wf: "wf-100" }).setProtectedHeader({ alg: "HS256", kid: "acme" }).setIssuer("acme").setAudience(PARTNER_AUDIENCE).setSubject("").setJti("j3c").setIssuedAt(clock).setExpirationTime(clock + 60).sign(new TextEncoder().encode(SECRET));
  check("A14c an empty subject", (await post(app, emptySub)).statusCode === 401);
  const noJti = await new SignJWT({ wf: "wf-100" }).setProtectedHeader({ alg: "HS256", kid: "acme" }).setIssuer("acme").setAudience(PARTNER_AUDIENCE).setSubject("u").setIssuedAt(clock).setExpirationTime(clock + 60).sign(new TextEncoder().encode(SECRET));
  check("A15 no jti", (await post(app, noJti)).statusCode === 401);
  const none = `${Buffer.from('{"alg":"none","kid":"acme"}').toString("base64url")}.${Buffer.from(JSON.stringify({ iss: "acme", aud: PARTNER_AUDIENCE, sub: "u", wf: "wf-100", jti: "j9", iat: clock, exp: clock + 60 })).toString("base64url")}.`;
  check("A16 alg none", (await post(app, none)).statusCode === 401);
  check("A17b not a JWT is 401, a missing token is 400, an oversized one is 400", (await post(app, "abcdefghijkl")).statusCode === 401 &&
    (await app.inject({ method: "POST", url: "/embed/session", headers: { "content-type": "application/json" }, payload: {} })).statusCode === 400 &&
    (await post(app, "a".repeat(5000))).statusCode === 400);
  // origin binding: a page of another origin holding a valid token
  const stolen = await tokenFor("wf-100");
  const fromAttacker = await post(app, stolen, ATTACKER_ORIGIN);
  const hs512 = await new SignJWT({ wf: "wf-100" }).setProtectedHeader({ alg: "HS512", kid: "acme" }).setIssuer("acme").setAudience(PARTNER_AUDIENCE).setSubject("u").setJti("j-512").setIssuedAt(clock).setExpirationTime(clock + 60).sign(new TextEncoder().encode(SECRET));
  check("A28 a token signed with HS512 is refused: only HS256 is accepted", (await post(app, hs512)).statusCode === 401);
  check("A18 a valid token presented by a page of another origin is 403 and no session is issued", fromAttacker.statusCode === 403 && fromAttacker.json().session === undefined);
  const again = await post(app, stolen, PARTNER_ORIGIN);
  check("A19 that refused attempt did burn the token (it was exchanged), so the attacker's copy is useless afterwards", again.statusCode === 401);
  check("A20 the partner's own origin and this API's own origin are accepted", (await post(app, await tokenFor("wf-100"), PARTNER_ORIGIN)).statusCode === 200 && (await post(app, await tokenFor("wf-100"), API_ORIGIN)).statusCode === 200);
  const s2 = (await post(app, await tokenFor("wf-100"))).json().session as string;
  const wrongOrigin = await app.inject({ method: "GET", url: "/embed/run-status", headers: { authorization: `Bearer ${s2}`, origin: ATTACKER_ORIGIN } });
  check("A21 a session used from another origin is 403", wrongOrigin.statusCode === 403);
  const corsOk = await app.inject({ method: "GET", url: "/embed/run-status", headers: { authorization: `Bearer ${s2}`, origin: PARTNER_ORIGIN } });
  check("A22 the partner's origin gets an exact allow-origin header, not a star", corsOk.headers["access-control-allow-origin"] === PARTNER_ORIGIN && corsOk.headers["vary"] === "Origin");
  const pre = await app.inject({ method: "OPTIONS", url: "/embed/session", headers: { origin: PARTNER_ORIGIN, "access-control-request-method": "POST" } });
  const preBad = await app.inject({ method: "OPTIONS", url: "/embed/session", headers: { origin: ATTACKER_ORIGIN, "access-control-request-method": "POST" } });
  check("A23 preflight: allowed for the partner, refused for another origin", pre.statusCode === 204 && pre.headers["access-control-allow-origin"] === PARTNER_ORIGIN && preBad.statusCode === 403 && preBad.headers["access-control-allow-origin"] === undefined);
  // frame page and assets
  const frame = await app.inject({ method: "GET", url: "/embed/frame?partner=acme" });
  const csp = String(frame.headers["content-security-policy"]);
  check("A24 the frame page says who may frame it, and nobody else", csp.includes(`frame-ancestors ${PARTNER_ORIGIN}`) && !csp.includes("*") && !csp.includes("'unsafe-inline'"), csp);
  check("A25 an unknown partner has no frame page", (await app.inject({ method: "GET", url: "/embed/frame?partner=nobody" })).statusCode === 404 && (await app.inject({ method: "GET", url: "/embed/frame?partner=constructor" })).statusCode === 404);
  check("A26 only the three scripts are served", (await app.inject({ method: "GET", url: "/embed/assets/sdk.js" })).statusCode === 200 && (await app.inject({ method: "GET", url: "/embed/assets/..%2F..%2Fpackage.json" })).statusCode === 404 && (await app.inject({ method: "GET", url: "/embed/assets/other.js" })).statusCode === 404);
  check("A27 the frame is not cached and sends no referrer", frame.headers["cache-control"] === "no-store" && frame.headers["referrer-policy"] === "no-referrer");
  await app.close();
}

// ================= B. every combination of seven faults against a model =================
{
  const { app } = await buildApp();
  let worlds = 0;
  let wrong = 0;
  let n = 0;
  const secret = new TextEncoder().encode(SECRET);
  for (const sig of [true, false])
    for (const aud of [PARTNER_AUDIENCE, "other"])
      for (const kid of ["acme", "unknown"])
        for (const expOk of [true, false])
          for (const life of [120, 900])
            for (const replay of [false, true])
              for (const hasWf of [true, false]) {
                const jti = `combo-${n++}`;
                const iat = clock;
                const exp = expOk ? iat + life : iat - 10;
                const issued = expOk ? iat : iat - life - 10;
                const build = () =>
                  new SignJWT(hasWf ? { wf: "wf-100" } : {})
                    .setProtectedHeader({ alg: "HS256", kid })
                    .setIssuer(kid)
                    .setAudience(aud)
                    .setSubject("u")
                    .setJti(jti)
                    .setIssuedAt(issued)
                    .setExpirationTime(exp)
                    .sign(sig ? secret : new TextEncoder().encode("w".repeat(40)));
                const token = await build();
                if (replay) await post(app, token); // burn it first (may itself be refused, which does not claim the id)
                const shouldBeAccepted = sig && aud === PARTNER_AUDIENCE && kid === "acme" && expOk && life <= 300 && hasWf;
                const expected = shouldBeAccepted && !replay;
                const res = await post(app, token);
                worlds++;
                if ((res.statusCode === 200) !== expected) {
                  wrong++;
                  if (wrong < 4) console.log(`      world ${JSON.stringify({ sig, aud, kid, expOk, life, replay, hasWf })} expected ${expected} got ${res.statusCode}`);
                }
              }
  console.log(`B1 worlds: ${worlds}`);
  check(`B1 ${worlds} combinations of seven faults: a session is issued exactly when no fault is present`, wrong === 0, `${wrong} wrong`);
  await app.close();
}

// ================= C. clocks, sessions and configuration =================
{
  let t = clock;
  const { app } = await buildApp({ now: () => t });
  const tok = await signPartnerToken({ partnerId: "acme", secret: SECRET, subject: "u", workflowId: "wf-100", now: t });
  const s = (await post(app, tok)).json().session as string;
  const read = () => app.inject({ method: "GET", url: "/embed/run-status", headers: { authorization: `Bearer ${s}` } });
  check("C1 a fresh session works", (await read()).statusCode === 200);
  t += 14 * 60;
  check("C2 fourteen minutes later it still works", (await read()).statusCode === 200);
  t += 2 * 60;
  check("C3 sixteen minutes later it is over", (await read()).statusCode === 401);
  await app.close();

  const { app: removed } = await buildApp();
  const s3 = (await post(removed, await tokenFor("wf-100"))).json().session as string;
  const { app: after } = await buildApp({ partners: { other: { secret: SECRET, origins: [PARTNER_ORIGIN] } } });
  check("C4 a session from before a partner was removed from the config stops working", (await after.inject({ method: "GET", url: "/embed/run-status", headers: { authorization: `Bearer ${s3}` } })).statusCode === 401);
  await removed.close();
  await after.close();

  const bad = (fn: () => unknown) => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  check("C5 weak secrets, no origins and a path as an origin are refused at start", bad(() => createEmbedAuth({ partners: { a: { secret: "short", origins: [PARTNER_ORIGIN] } }, sessionSecret: SESSION_SECRET })) &&
    bad(() => createEmbedAuth({ partners: { a: { secret: SECRET, origins: [] } }, sessionSecret: SESSION_SECRET })) &&
    bad(() => createEmbedAuth({ partners: { a: { secret: SECRET, origins: [`${PARTNER_ORIGIN}/path`] } }, sessionSecret: SESSION_SECRET })) &&
    bad(() => createEmbedAuth({ partners: { a: { secret: SECRET, origins: [PARTNER_ORIGIN] } }, sessionSecret: "short" })));
  const store = new MemoryJtiStore();
  check("C6 the jti store frees an id once it has expired", store.claim("a", 100, 50) && !store.claim("a", 100, 60) && store.claim("a", 200, 150));
  check("C7 EmbedAuthError carries a code", new EmbedAuthError("replayed").code === "replayed");
}

// ================= D. real Chromium, three origins =================
// EMBED_SKIP_BROWSER=1 skips this section; the mutation run uses it for guards that live on the server.
if (process.env.EMBED_SKIP_BROWSER !== "1") {
const partnerMints: string[] = [];
const { app: apiApp } = await buildApp();
await apiApp.listen({ port: P_API, host: "127.0.0.1" });

const portalHtml = (mode: "frame" | "direct") => `<!doctype html><html><head><meta charset="utf-8"><title>Partner portal</title>
<style>*{color:red!important;font-size:30px!important} div,p,h3,progress{display:none!important} #hostp{color:blue!important;font-size:11px!important}</style>
<script src="${API_ORIGIN}/embed/assets/sdk.js"></script></head><body>
<p id="hostp">Portal paragraph</p><h3 id="hosth">Portal heading</h3><section id="mount"></section>
<script>
${mode === "frame"
    ? `window.mounted = AutoflowEmbed.mount(document.getElementById('mount'), {
         frameUrl: ${JSON.stringify(API_ORIGIN)}, partner: 'acme',
         getToken: async () => (await fetch('/sso-token')).text(),
         onSignedIn: () => { window.signedIn = true; }, onError: (e) => { window.embedError = String(e); } });`
    : `window.directReady = true;`}
</script></body></html>`;

const portal = http.createServer(async (req, res) => {
  if (req.url === "/sso-token") {
    partnerMints.push("mint");
    const t = await tokenFor("wf-100");
    res.setHeader("content-type", "text/plain").end(t);
  } else if (req.url === "/direct") res.setHeader("content-type", "text/html").end(portalHtml("direct"));
  else res.setHeader("content-type", "text/html").end(portalHtml("frame"));
});
const attacker = http.createServer(async (req, res) => {
  res.setHeader("content-type", "text/html");
  if (req.url === "/frame-it") res.end(`<!doctype html><body><iframe id="f" src="${API_ORIGIN}/embed/frame?partner=acme"></iframe></body>`);
  else res.end(`<!doctype html><body>attacker</body>`);
});
await new Promise<void>((r) => portal.listen(P_PARTNER, "127.0.0.1", r));
await new Promise<void>((r) => attacker.listen(P_ATTACKER, "127.0.0.2", r));

let browser: Browser | undefined;
try {
  browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 900, height: 700 } });
  // axe-core is injected as an init script so the frame's strict CSP (no inline script) does not stop it.
  await ctx.addInitScript({ content: readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8") });
  const wcag = (t: Page | Frame, include?: string[]) =>
    t.evaluate(
      async (inc) => {
        const r = await (window as any).axe.run(inc ? { include: [inc] } : document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] } });
        return { violations: r.violations.map((v: any) => `${v.id}: ${v.nodes.map((n: any) => n.target.join(" ")).join(", ")}`), passes: r.passes.length, ids: r.passes.map((p: any) => p.id), incomplete: r.incomplete.map((p: any) => p.id) };
      },
      include ?? null,
    );
  const waitFor = async <T,>(fn: () => Promise<T | false | null | undefined>, ms = 8000): Promise<T | null> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn().catch(() => null);
      if (v) return v;
      await new Promise((r) => setTimeout(r, 150));
    }
    return null;
  };
  const apiFrame = (page: Page): Frame | undefined => page.frames().find((f) => f.url().startsWith(`${API_ORIGIN}/embed/frame`));
  const shadowText = (f: Frame, sel: string) =>
    f.evaluate((s) => document.getElementById("w")!.shadowRoot!.querySelector(s)?.textContent ?? null, sel);

  // D1: the embedded view signs itself in and shows the run
  const page = await ctx.newPage();
  await page.goto(`${PARTNER_ORIGIN}/`);
  const state = await waitFor(async () => {
    const f = apiFrame(page);
    return f ? await shadowText(f, ".state") : null;
  });
  check("D1 the iframe handshake runs and the run is drawn inside the frame's shadow root", state === "Running: 2 of 5 steps", String(state));
  check("D2 the partner's server minted exactly one token for it", partnerMints.length === 1);
  check("D3 the SDK was told the sign-in worked", (await waitFor(() => page.evaluate(() => (window as any).signedIn === true))) === true);
  const h = await waitFor(async () => {
    const v = await page.evaluate(() => (document.querySelector("iframe") as HTMLIFrameElement).style.height);
    return v && v !== "120px" ? v : false;
  });
  check("D4 the frame asked the parent to resize, and the iframe took the height", !!h && parseInt(h) > 40 && parseInt(h) < 400, String(h));
  const cardTitle = await shadowText(apiFrame(page)!, "h3");
  check("D5 the card shows the workflow's name", cardTitle === "Nightly price check");

  // the run changes, the poll picks it up
  runs["wf-100"] = { ...runs["wf-100"]!, status: "succeeded", stepsDone: 5 };
  const done = await waitFor(async () => {
    const t = await shadowText(apiFrame(page)!, ".state");
    return t === "Finished: 5 of 5 steps" ? t : false;
  }, 7000);
  check("D6 the frame polls and shows the finished run", done === "Finished: 5 of 5 steps");
  const axeFrame = await wcag(apiFrame(page)!);
  check("D6b the finished card inside the frame has no WCAG 2.1 A or AA violation (axe-core, colour contrast included)", axeFrame.violations.length === 0 && axeFrame.ids.includes("color-contrast"), JSON.stringify(axeFrame));
  const axeTop = await wcag(page);
  check("D6c the partner page that holds the iframe has none either: the SDK gives the iframe a title", axeTop.violations.filter((v: string) => v.startsWith("frame-title")).length === 0, JSON.stringify(axeTop));
  runs["wf-100"] = { ...runs["wf-100"]!, status: "running", stepsDone: 2 };

  // D7: an attacker page tries to frame the same URL
  const evil = await ctx.newPage();
  const refused: string[] = [];
  evil.on("console", (m) => refused.push(m.text()));
  await evil.goto(`${ATTACKER_ORIGIN}/frame-it`);
  await new Promise((r) => setTimeout(r, 800));
  const inner = apiFrame(evil);
  const innerBody = inner ? await inner.evaluate(() => document.body?.innerHTML ?? "").catch(() => "") : "";
  check("D7 the browser refuses to frame the page for another origin (frame-ancestors)", refused.some((m) => /frame-ancestors/.test(m)) && !innerBody.includes("autoflow-run-status"), refused.join(" | "));

  // D8: from the attacker's origin, a stolen token cannot be turned into a session by the browser
  const stolen = await tokenFor("wf-100");
  const attackerFetch = await evil.evaluate(async ({ api, token }) => {
    try {
      const r = await fetch(`${api}/embed/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
      return `status ${r.status}`;
    } catch (e) {
      return `blocked ${(e as Error).name}`;
    }
  }, { api: API_ORIGIN, token: stolen });
  check("D8 the attacker page cannot read a session out of the exchange (preflight refused)", attackerFetch.startsWith("blocked"), attackerFetch);
  check("D8b the token was not burned by the refused preflight, so the server saw no session request from that origin", (await post(apiApp, stolen, ATTACKER_ORIGIN)).statusCode === 403);

  // D9: message injection. The attacker opens the partner page and posts a token for another customer's run into the frame.
  const injectTarget = await ctx.newPage();
  await injectTarget.goto(`${ATTACKER_ORIGIN}/`);
  const [popup] = await Promise.all([ctx.waitForEvent("page"), injectTarget.evaluate((u) => { (window as any).w = window.open(u); }, `${PARTNER_ORIGIN}/`)]);
  await waitFor(async () => {
    const f = apiFrame(popup);
    return f ? await shadowText(f, ".state") : null;
  });
  const foreign = await tokenFor("wf-secret");
  await injectTarget.evaluate(({ token }) => {
    const w = (window as any).w as Window;
    (w.frames[0] as Window).postMessage({ type: "autoflow:token", token }, "*");
  }, { token: foreign });
  await new Promise((r) => setTimeout(r, 1200));
  const titleAfter = await shadowText(apiFrame(popup)!, "h3");
  check("D9 a token posted into the frame by another window is ignored, the card still shows its own run", titleAfter === "Nightly price check", String(titleAfter));
  check("D9b and that token was never exchanged", (await post(apiApp, foreign)).statusCode === 200);

  // D9c: another window of the PARTNER's own origin (a second tab the portal opened) posts into the first tab's frame.
  // The origin is allowed, so only the "must come from window.parent" rule stops it.
  const foreign2 = await tokenFor("wf-secret");
  const [second] = await Promise.all([ctx.waitForEvent("page"), page.evaluate((u) => { window.open(u); }, `${PARTNER_ORIGIN}/direct`)]);
  await second.waitForLoadState();
  await second.evaluate(({ token }) => {
    (window.opener.frames[0] as Window).postMessage({ type: "autoflow:token", token }, "*");
  }, { token: foreign2 });
  await new Promise((r) => setTimeout(r, 1200));
  check("D9c a token posted into the frame by another window of the partner's own origin is ignored", (await shadowText(apiFrame(page)!, "h3")) === "Nightly price check");
  await second.close();

  // D10: a message from the frame's origin that did not come from the frame is ignored by the SDK
  const sdkIgnores = await page.evaluate(async () => {
    const before = (document.querySelector("iframe") as HTMLIFrameElement).style.height;
    window.postMessage({ type: "autoflow:resize", height: 3 }, "*");
    await new Promise((r) => setTimeout(r, 200));
    return before === (document.querySelector("iframe") as HTMLIFrameElement).style.height;
  });
  check("D10 the SDK ignores a resize that did not come from its own iframe", sdkIgnores);

  // D10b: a second frame of the SAME origin as the real one sends the same ready message; the SDK must not hand it a token
  const mintsBefore = partnerMints.length;
  await page.evaluate((src) => {
    const f = document.createElement("iframe");
    f.src = src;
    document.getElementById("mount")!.append(f);
  }, `${API_ORIGIN}/embed/frame?partner=acme`);
  await new Promise((r) => setTimeout(r, 1500));
  check("D10b a ready message from another frame of the frame's own origin does not make the SDK mint or send a token", partnerMints.length === mintsBefore, `${partnerMints.length - mintsBefore} extra`);

  // D11 and D12: the web component mounted straight into a hostile page
  const direct = await ctx.newPage();
  await direct.goto(`${PARTNER_ORIGIN}/direct`);
  await direct.addScriptTag({ url: `${API_ORIGIN}/embed/assets/widget.js` });
  const probe = await direct.evaluate(() => {
    const el = document.createElement("autoflow-run-status") as any;
    document.body.append(el);
    el.data = { name: "Direct card", status: "failed", stepsDone: 1, stepsTotal: 4 };
    const root = el.shadowRoot as ShadowRoot;
    const state = root.querySelector(".state") as HTMLElement;
    const h3 = root.querySelector("h3") as HTMLElement;
    const host = document.getElementById("hostp") as HTMLElement;
    return {
      shown: getComputedStyle(h3).display,
      stateColor: getComputedStyle(state).color,
      stateSize: getComputedStyle(state).fontSize,
      hostColor: getComputedStyle(host).color,
      hostSize: getComputedStyle(host).fontSize,
      hostHeadingSize: getComputedStyle(document.getElementById("hosth")!).fontSize,
      text: state.textContent,
      leakedRules: Array.from(document.styleSheets).some((s) => { try { return Array.from(s.cssRules).some((r) => r.cssText.includes("card")); } catch { return false; } }),
    };
  });
  check("D11 the host's CSS (display:none on h3, red text, 30px) does not reach inside the shadow root", probe.shown === "block" && probe.stateColor === "rgb(207, 34, 46)" && probe.stateSize === "14px", JSON.stringify(probe));
  const axeFailed = await wcag(direct, ["autoflow-run-status"]);
  check("D11b the failed-run card (red text) passes the contrast rules while the host page is hostile", axeFailed.violations.length === 0 && axeFailed.ids.includes("color-contrast"), JSON.stringify(axeFailed));
  check("D12 the widget's CSS does not reach the host page", probe.hostColor === "rgb(0, 0, 255)" && probe.hostSize === "11px" && probe.hostHeadingSize === "30px" && !probe.leakedRules, JSON.stringify(probe));
  const xss = await direct.evaluate(() => {
    const el = document.querySelector("autoflow-run-status") as any;
    el.data = { name: "<img src=x onerror=window.pwned=1>", status: "running", stepsDone: 0, stepsTotal: 0 };
    return { pwned: (window as any).pwned === 1, imgs: el.shadowRoot.querySelectorAll("img").length, name: el.shadowRoot.querySelector("h3").textContent };
  });
  check("D13 a workflow name with HTML in it is drawn as text", !xss.pwned && xss.imgs === 0 && xss.name.startsWith("<img"));
} finally {
  if (browser) await browser.close();
  portal.close();
  attacker.close();
  await apiApp.close();
}
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
