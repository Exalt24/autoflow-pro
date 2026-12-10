// LIFESPAN: permanent
// Clerk session token verification, Svix webhook verification and the Fastify routes around them.
// The key set is served by a stand-in server on 127.0.0.1 written from Clerk's "Manual JWT verification" and
// Svix's "Verifying Webhooks Manually" pages; no Clerk instance, account or network is used.
// Tokens carry the claims Clerk documents (azp exp fva iat iss jti nbf sid sub v, pla fea sts).
// Run: npm run test:clerk
import http from "node:http";
import { createHmac, randomBytes } from "node:crypto";
import Fastify from "fastify";
import { SignJWT, exportJWK, generateKeyPair, type JWK, type CryptoKey } from "jose";
import { createClerkVerifier, ClerkAuthError, readSessionToken } from "../src/auth/clerk.js";
import { verifySvixSignature, SvixError } from "../src/auth/svix.js";
import { MemoryWebhookStore, registerClerkWebhook, requireClerkSession, requireFeature } from "../src/auth/clerkFastify.js";

let passed = 0;
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) passed++;
  else failed++;
  if (!ok) console.log(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`);
};

// ---- seeded random (mulberry32) so a failing world can be replayed
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- stand-in JWKS server (the instance's /.well-known/jwks.json)
type Key = { kid: string; privateKey: CryptoKey; jwk: JWK };
async function newKey(kid: string): Promise<Key> {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { modulusLength: 2048, extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
  return { kid, privateKey, jwk };
}
const keys: { published: Key[]; mode: "ok" | "down" | "garbage" | "slow"; hits: number } = { published: [], mode: "ok", hits: 0 };
const jwksServer = http.createServer((req, res) => {
  if (req.url !== "/.well-known/jwks.json") {
    res.statusCode = 404;
    return res.end();
  }
  keys.hits++;
  if (keys.mode === "down") {
    res.statusCode = 503;
    return res.end("down");
  }
  if (keys.mode === "garbage") return res.end("<html>not json</html>");
  if (keys.mode === "slow") return; // never answers
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ keys: keys.published.map((k) => k.jwk) }));
});
await new Promise<void>((r) => jwksServer.listen(0, "127.0.0.1", r));
const port = (jwksServer.address() as { port: number }).port;
const ISSUER = `http://127.0.0.1:${port}`;
const ORIGIN = "https://app.example.test";
const NOW = 1_800_000_000;

const k1 = await newKey("ins_k1");
const k2 = await newKey("ins_k2");
const stranger = await newKey("ins_k1"); // same kid as k1, a different key: the signature must not verify
keys.published = [k1];

const verifier = (over: Partial<Parameters<typeof createClerkVerifier>[0]> = {}) =>
  createClerkVerifier({ issuer: ISSUER, authorizedParties: [ORIGIN], now: () => NOW, jwksCooldownMs: 0, ...over });

type Claims = { sub?: string; sid?: string; azp?: string | null; sts?: string; exp?: number; nbf?: number; iat?: number; iss?: string; pla?: string; fea?: string; v?: number };
async function mint(key: Key, c: Claims = {}, header: Record<string, unknown> = {}): Promise<string> {
  const { sub, iss, iat, exp, nbf, azp, ...rest } = c;
  const payload: Record<string, unknown> = { v: 2, jti: "jti_1", sid: "sess_123", ...rest };
  if (azp === undefined) payload.azp = ORIGIN;
  else if (azp !== null) payload.azp = azp;
  return new SignJWT(payload as never)
    .setProtectedHeader({ alg: "RS256", kid: key.kid, typ: "JWT", ...header })
    .setSubject(sub ?? "user_123")
    .setIssuer(iss ?? ISSUER)
    .setIssuedAt(iat ?? NOW - 10)
    .setExpirationTime(exp ?? NOW + 60)
    .setNotBefore(nbf ?? NOW - 10)
    .sign(key.privateKey);
}
const code = async (v: ReturnType<typeof verifier>, token: string | null | undefined) => {
  try {
    await v.verify(token);
    return "ok";
  } catch (e) {
    return e instanceof ClerkAuthError ? e.code : `THROW ${(e as Error).message}`;
  }
};
const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

// ============ A. session token, one fault at a time, each beside a positive control ============
{
  const v = verifier();
  const good = await mint(k1);
  check("A0 a valid token is accepted (positive control)", (await code(v, good)) === "ok");
  const s = await v.verify(good);
  check("A0b claims come out: user, session, issuer, azp", s.userId === "user_123" && s.sessionId === "sess_123" && s.issuer === ISSUER && s.authorizedParty === ORIGIN);

  check("A1 no token", (await code(v, undefined)) === "missing-token" && (await code(v, "")) === "missing-token");
  check("A2 expired by one minute", (await code(v, await mint(k1, { exp: NOW - 60 }))) === "expired");
  check("A3 expired inside the clock tolerance is still accepted", (await code(v, await mint(k1, { exp: NOW - 3 }))) === "ok");
  check("A4 not yet valid", (await code(v, await mint(k1, { nbf: NOW + 120 }))) === "not-yet-valid");
  check("A5 other issuer", (await code(v, await mint(k1, { iss: "https://evil.example" }))) === "bad-issuer");
  check("A6 azp from an origin that is not permitted", (await code(v, await mint(k1, { azp: "https://evil.example" }))) === "bad-azp");
  check("A7 azp absent is allowed, as the page says", (await code(v, await mint(k1, { azp: null }))) === "ok");
  check("A8 pending session", (await code(v, await mint(k1, { sts: "pending" }))) === "pending-session");
  check("A9 active status is fine", (await code(v, await mint(k1, { sts: "active" }))) === "ok");
  check("A10 tampered payload", (await code(v, (() => { const [h, , sg] = good.split("."); return `${h}.${b64u({ sub: "user_admin", exp: NOW + 60, iat: NOW, nbf: NOW, iss: ISSUER, sid: "s" })}.${sg}`; })())) === "bad-signature");
  check("A11 signed by a stranger's key under the same kid", (await code(v, await mint(stranger))) === "bad-signature");
  check("A12 kid the instance never published", (await code(v, await mint(k2))) === "bad-signature");
  check("A13 garbage", (await code(v, "not.a.jwt")) === "malformed" && (await code(v, "x")) === "malformed");
  check("A14 alg none", (await code(v, `${b64u({ alg: "none", typ: "JWT" })}.${b64u({ sub: "user_1", sid: "s", iss: ISSUER, exp: NOW + 60, iat: NOW, nbf: NOW })}.`)) === "bad-algorithm");
  const hs = await new SignJWT({ sid: "s", azp: ORIGIN, nbf: NOW - 5 }).setProtectedHeader({ alg: "HS256", kid: "ins_k1" }).setSubject("u").setIssuer(ISSUER).setIssuedAt(NOW).setExpirationTime(NOW + 60).sign(randomBytes(32));
  check("A15 HS256", (await code(v, hs)) === "bad-algorithm");
  const ec = await generateKeyPair("ES256");
  const es = await new SignJWT({ sid: "s", azp: ORIGIN, nbf: NOW - 5 }).setProtectedHeader({ alg: "ES256", kid: "ins_k1" }).setSubject("u").setIssuer(ISSUER).setIssuedAt(NOW).setExpirationTime(NOW + 60).sign(ec.privateKey);
  check("A16 ES256", (await code(v, es)) === "bad-algorithm");
  check("A17 empty sid", (await code(v, await mint(k1, { sid: "" }))) === "missing-claim");
  const noNbf = await new SignJWT({ sid: "s", azp: ORIGIN }).setProtectedHeader({ alg: "RS256", kid: "ins_k1" }).setSubject("u").setIssuer(ISSUER).setIssuedAt(NOW - 5).setExpirationTime(NOW + 60).sign(k1.privateKey);
  check("A18 no nbf is not a Clerk session token", (await code(v, noNbf)) === "missing-claim");
  const noSid = await new SignJWT({ azp: ORIGIN }).setProtectedHeader({ alg: "RS256", kid: "ins_k1" }).setSubject("u").setIssuer(ISSUER).setIssuedAt(NOW - 5).setNotBefore(NOW - 5).setExpirationTime(NOW + 60).sign(k1.privateKey);
  check("A19 no sid", (await code(v, noSid)) === "missing-claim");
  const noExp = await new SignJWT({ sid: "s", azp: ORIGIN }).setProtectedHeader({ alg: "RS256", kid: "ins_k1" }).setSubject("u").setIssuer(ISSUER).setIssuedAt(NOW - 5).setNotBefore(NOW - 5).sign(k1.privateKey);
  check("A29 a token that never expires is refused", (await code(v, noExp)) === "missing-claim");
  const noSub = await new SignJWT({ sid: "s", azp: ORIGIN }).setProtectedHeader({ alg: "RS256", kid: "ins_k1" }).setIssuer(ISSUER).setIssuedAt(NOW - 5).setNotBefore(NOW - 5).setExpirationTime(NOW + 60).sign(k1.privateKey);
  check("A30 a token with no subject is refused", (await code(v, noSub)) === "missing-claim");
  check("A20 an empty authorized party list is refused at construction", (() => { try { createClerkVerifier({ issuer: ISSUER, authorizedParties: [] }); return false; } catch { return true; } })());

  // plan and features
  const withPlan = await v.verify(await mint(k1, { pla: "u:free", fea: "o:dashboard,o:teams" }));
  check("A21 plan and features are read from pla and fea", withPlan.plan?.slug === "free" && withPlan.plan.scope === "u" && withPlan.features.has("o:dashboard") && withPlan.features.has("o:teams") && withPlan.features.size === 2);
  const noPlan = await v.verify(await mint(k1));
  check("A22 no plan claim means no plan and no features", noPlan.plan === null && noPlan.features.size === 0);
  const oddPlan = await v.verify(await mint(k1, { pla: "o:pro,u:free", fea: "" }));
  check("A23 first plan wins, an empty fea is empty", oddPlan.plan?.slug === "pro" && oddPlan.plan.scope === "o" && oddPlan.features.size === 0);
  const badPlan = await v.verify(await mint(k1, { pla: "root;drop" }));
  check("A24 a plan that is not scope:slug is ignored", badPlan.plan === null);

  // token transport
  check("A25 bearer header", readSessionToken({ authorization: "Bearer abc.def.ghi" }) === "abc.def.ghi");
  check("A26 cookie", readSessionToken({ cookie: "a=1; __session=abc.def.ghi; b=2" }) === "abc.def.ghi");
  check("A27 a malformed Authorization header does not fall back to the cookie", readSessionToken({ authorization: "Basic xyz", cookie: "__session=abc" }) === null);
  check("A28 neither", readSessionToken({}) === null && readSessionToken({ cookie: "a=1" }) === null);
}

// ============ B. key set behaviour ============
{
  keys.published = [k1];
  keys.hits = 0;
  const v = verifier();
  const t1 = await mint(k1);
  await v.verify(t1);
  await v.verify(t1);
  await v.verify(t1);
  check("B1 the key set is cached: three tokens, one fetch", keys.hits === 1, `hits ${keys.hits}`);

  check("B2 a token under a new key is refused before the key is published", (await code(v, await mint(k2))) === "bad-signature");
  keys.published = [k1, k2];
  check("B3 after rotation the new key verifies, and the old one still does", (await code(v, await mint(k2))) === "ok" && (await code(v, t1)) === "ok");
  keys.published = [k2];
  const fresh = verifier();
  check("B4 a retired key stops verifying once the set is refetched", (await code(fresh, await mint(k1))) === "bad-signature" && (await code(fresh, await mint(k2))) === "ok");

  keys.published = [k1];
  keys.mode = "down";
  const cold = verifier();
  check("B5 key set down and nothing cached: keys-unavailable (503), never an accept", (await code(cold, await mint(k1))) === "keys-unavailable");
  keys.mode = "garbage";
  check("B6 key set that is not JSON: keys-unavailable", (await code(verifier(), await mint(k1))) === "keys-unavailable");
  keys.mode = "slow";
  const t0 = Date.now();
  check("B7 key set that never answers: gives up inside the timeout", (await code(verifier({ jwksTimeoutMs: 300 }), await mint(k1))) === "keys-unavailable" && Date.now() - t0 < 2500);
  keys.mode = "ok";
  const warm = verifier();
  await warm.verify(await mint(k1));
  keys.mode = "down";
  check("B8 key set goes down after it was cached: cached keys keep verifying", (await code(warm, await mint(k1))) === "ok");
  keys.mode = "ok";
}

// ============ C. every combination of eight independent faults against a model ============
{
  keys.published = [k1];
  const v = verifier();
  const dims = {
    exp: [NOW + 60, NOW - 60],
    nbf: [NOW - 10, NOW + 120],
    iss: [ISSUER, "https://evil.example"],
    azp: [ORIGIN, "https://evil.example", null],
    sts: ["active", "pending"],
    signer: ["k1", "stranger", "k2"],
    alg: ["RS256", "HS256", "none"],
  } as const;
  let worlds = 0;
  let wrong = 0;
  const ec = await generateKeyPair("ES256");
  void ec;
  for (const exp of dims.exp)
    for (const nbf of dims.nbf)
      for (const iss of dims.iss)
        for (const azp of dims.azp)
          for (const sts of dims.sts)
            for (const signer of dims.signer)
              for (const alg of dims.alg) {
                const claims = { exp, nbf, iss, azp, sts };
                let token: string;
                if (alg === "RS256") token = await mint(signer === "k1" ? k1 : signer === "k2" ? k2 : stranger, claims);
                else if (alg === "HS256") token = await new SignJWT({ sid: "s", azp: azp ?? undefined, sts, nbf }).setProtectedHeader({ alg: "HS256", kid: "ins_k1" }).setSubject("u").setIssuer(iss).setIssuedAt(NOW).setExpirationTime(exp).sign(randomBytes(32));
                else token = `${b64u({ alg: "none" })}.${b64u({ sub: "u", sid: "s", iss, exp, nbf, iat: NOW, azp: azp ?? undefined, sts })}.`;
                const expected = alg === "RS256" && signer === "k1" && exp > NOW && nbf <= NOW && iss === ISSUER && (azp === null || azp === ORIGIN) && sts === "active";
                const got = (await code(v, token)) === "ok";
                worlds++;
                if (got !== expected) {
                  wrong++;
                  if (wrong < 4) console.log(`      world ${JSON.stringify({ ...claims, signer, alg })} expected ${expected} got ${got}`);
                }
              }
  console.log(`C1 worlds: ${worlds}`);
  check(`C1 ${worlds} combinations of eight faults: accepted exactly when no fault is present`, wrong === 0, `${wrong} wrong`);
}

// ============ D. Svix signatures ============
const SECRET = "whsec_plJ3nmyCDGBKInavdOK15jsl"; // the example secret printed on Svix's documentation page, not a credential
const sign = (secret: string, id: string, ts: number | string, body: string) =>
  `v1,${createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${id}.${ts}.${body}`).digest("base64")}`;
const svixCode = (secret: string, body: string | Buffer, headers: Record<string, string | string[] | undefined>, now: number) => {
  try {
    verifySvixSignature(secret, body, headers, { now: () => now });
    return "ok";
  } catch (e) {
    return e instanceof SvixError ? e.code : `THROW ${(e as Error).message}`;
  }
};
{
  // The example on Svix's manual verification page, checked against our own signer and verifier.
  const docBody = '{"event_type":"ping","data":{"success":true}}';
  const docId = "msg_loFOjxBNrRLzqYUf";
  const docTs = 1731705121;
  const docSig = "v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=";
  check("D0 our signer reproduces the signature printed on Svix's page", sign(SECRET, docId, docTs, docBody) === docSig);
  const h = { "svix-id": docId, "svix-timestamp": String(docTs), "svix-signature": docSig };
  check("D1 the documented example verifies (positive control)", svixCode(SECRET, docBody, h, docTs + 5) === "ok");
  check("D2 one byte of the body changed", svixCode(SECRET, docBody.replace("true", "tru3"), h, docTs) === "no-matching-signature");
  check("D3 the body re-serialised with other spacing", svixCode(SECRET, JSON.stringify(JSON.parse(docBody), null, 2), h, docTs) === "no-matching-signature");
  check("D4 another id", svixCode(SECRET, docBody, { ...h, "svix-id": "msg_other" }, docTs) === "no-matching-signature");
  check("D5 another timestamp (signature was for the old one)", svixCode(SECRET, docBody, { ...h, "svix-timestamp": String(docTs + 1) }, docTs + 1) === "no-matching-signature");
  check("D6 another secret", svixCode("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", docBody, h, docTs) === "no-matching-signature"); // second example secret from Svix's documentation, not a credential
  check("D7 a stale timestamp, six minutes old", svixCode(SECRET, docBody, h, docTs + 360) === "timestamp-outside-tolerance");
  check("D8 a timestamp from the future, six minutes ahead", svixCode(SECRET, docBody, h, docTs - 360) === "timestamp-outside-tolerance");
  check("D9 exactly at the tolerance edge is accepted, one second over is not", svixCode(SECRET, docBody, h, docTs + 300) === "ok" && svixCode(SECRET, docBody, h, docTs + 301) === "timestamp-outside-tolerance");
  check("D10 missing headers", svixCode(SECRET, docBody, { ...h, "svix-id": undefined }, docTs) === "missing-header" && svixCode(SECRET, docBody, { ...h, "svix-signature": undefined }, docTs) === "missing-header");
  check("D11 a repeated header is refused", svixCode(SECRET, docBody, { ...h, "svix-id": [docId, docId] }, docTs) === "missing-header");
  check("D12 timestamp that is not a number", svixCode(SECRET, docBody, { ...h, "svix-timestamp": "1e9" }, docTs) === "bad-timestamp" && svixCode(SECRET, docBody, { ...h, "svix-timestamp": "-5" }, docTs) === "bad-timestamp");
  check("D13 secret without the whsec_ prefix or empty", svixCode("plJ3nmyCDGBKInavdOK15jsl", docBody, h, docTs) === "bad-secret" && svixCode("whsec_", docBody, h, docTs) === "bad-secret");
  // rotation: the header lists signatures for the old and the new secret; either secret verifies
  const OLD = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"; // example secret from Svix's documentation, not a credential
  const both = { ...h, "svix-signature": `${sign(OLD, docId, docTs, docBody)} ${docSig}` };
  check("D14 a list of two signatures verifies with either secret", svixCode(SECRET, docBody, both, docTs) === "ok" && svixCode(OLD, docBody, both, docTs) === "ok");
  check("D15 a v2 signature is not trusted", svixCode(SECRET, docBody, { ...h, "svix-signature": docSig.replace("v1,", "v2,") }, docTs) === "no-matching-signature");
  check("D16 a signature of the wrong length or not base64 is a non-match, not a crash", svixCode(SECRET, docBody, { ...h, "svix-signature": "v1,AAAA v1,!!! v1," }, docTs) === "no-matching-signature");
  check("D17 raw bytes are what is signed (a Buffer with non-ASCII text)", (() => {
    const raw = Buffer.from('{"name":"José 日本"}', "utf8");
    const sg = `v1,${createHmac("sha256", Buffer.from(SECRET.slice(6), "base64")).update(Buffer.concat([Buffer.from("m.1."), raw])).digest("base64")}`;
    return svixCode(SECRET, raw, { "svix-id": "m", "svix-timestamp": "1", "svix-signature": sg }, 1) === "ok";
  })());

  // seeded random worlds: a correct signature always verifies, any single byte change in body, id or timestamp never does
  const rand = rng(20261211);
  let bad = 0;
  for (let i = 0; i < 300; i++) {
    const len = Math.floor(rand() * 200);
    const body = Array.from({ length: len }, () => String.fromCharCode(32 + Math.floor(rand() * 95))).join("");
    const id = `msg_${Math.floor(rand() * 1e9)}`;
    const ts = 1_700_000_000 + Math.floor(rand() * 1e6);
    const hh = { "svix-id": id, "svix-timestamp": String(ts), "svix-signature": sign(SECRET, id, ts, body) };
    if (svixCode(SECRET, body, hh, ts) !== "ok") bad++;
    if (body.length > 0) {
      const at = Math.floor(rand() * body.length);
      const mutated = body.slice(0, at) + String.fromCharCode(((body.charCodeAt(at) - 31) % 95) + 32) + body.slice(at + 1);
      if (mutated !== body && svixCode(SECRET, mutated, hh, ts) === "ok") bad++;
    }
    if (svixCode(SECRET, body, { ...hh, "svix-id": id + "x" }, ts) === "ok") bad++;
  }
  check("D18 300 seeded worlds: correct signatures verify, a changed body or id never does", bad === 0, `${bad} violations`);
}

// ============ E. Fastify routes ============
{
  keys.published = [k1];
  const app = Fastify();
  const v = verifier();
  app.get("/me", { preHandler: requireClerkSession(v) }, async (req) => ({ user: req.clerk!.userId }));
  app.get("/pro", { preHandler: [requireClerkSession(v), requireFeature("o:dashboard")] }, async () => ({ ok: true }));
  const store = new MemoryWebhookStore();
  const handled: string[] = [];
  let failNext = false;
  let clock = 1_700_000_000;
  registerClerkWebhook(app, {
    path: "/webhooks/clerk",
    secret: SECRET,
    store,
    now: () => clock,
    handle: async (ev) => {
      if (failNext) {
        failNext = false;
        throw new Error("db down");
      }
      handled.push(ev.type);
    },
  });
  await app.ready();

  const good = await mint(k1);
  const ok = await app.inject({ method: "GET", url: "/me", headers: { authorization: `Bearer ${good}` } });
  check("E1 a signed-in request reaches the handler", ok.statusCode === 200 && ok.json().user === "user_123");
  const none = await app.inject({ method: "GET", url: "/me" });
  const expired = await app.inject({ method: "GET", url: "/me", headers: { authorization: `Bearer ${await mint(k1, { exp: NOW - 60 })}` } });
  const forged = await app.inject({ method: "GET", url: "/me", headers: { authorization: `Bearer ${await mint(stranger)}` } });
  check("E2 missing, expired and forged tokens get the same 401 body", none.statusCode === 401 && expired.statusCode === 401 && forged.statusCode === 401 && none.body === expired.body && expired.body === forged.body);
  const viaCookie = await app.inject({ method: "GET", url: "/me", headers: { cookie: `__session=${good}` } });
  check("E3 the __session cookie works", viaCookie.statusCode === 200);
  const viaQuery = await app.inject({ method: "GET", url: `/me?token=${good}` });
  check("E4 a token in the query string is not read", viaQuery.statusCode === 401);

  const proTok = await mint(k1, { pla: "o:pro", fea: "o:dashboard" });
  const freeTok = await mint(k1, { pla: "u:free", fea: "" });
  const pro = await app.inject({ method: "GET", url: "/pro", headers: { authorization: `Bearer ${proTok}` } });
  const free = await app.inject({ method: "GET", url: "/pro", headers: { authorization: `Bearer ${freeTok}` } });
  const anon = await app.inject({ method: "GET", url: "/pro" });
  check("E5 entitlement: the feature opens the route, the free plan gets 403, nobody gets 401", pro.statusCode === 200 && free.statusCode === 403 && anon.statusCode === 401);

  keys.mode = "down";
  const down = verifier();
  const app2 = Fastify();
  app2.get("/me", { preHandler: requireClerkSession(down) }, async () => ({ ok: true }));
  const unavailable = await app2.inject({ method: "GET", url: "/me", headers: { authorization: `Bearer ${good}` } });
  check("E6 keys unreachable is a 503 and the handler never runs", unavailable.statusCode === 503);
  keys.mode = "ok";
  await app2.close();

  const body = JSON.stringify({ type: "user.created", data: { id: "user_1" } });
  const post = (id: string, ts: number, b: string, sig?: string, ct = "application/json") =>
    app.inject({ method: "POST", url: "/webhooks/clerk", headers: { "content-type": ct, "svix-id": id, "svix-timestamp": String(ts), "svix-signature": sig ?? sign(SECRET, id, ts, b) }, payload: b });
  const r1 = await post("msg_1", clock, body);
  check("E7 a signed delivery is handled once", r1.statusCode === 200 && handled.length === 1 && handled[0] === "user.created");
  const r2 = await post("msg_1", clock, body);
  check("E8 the same delivery again is acknowledged and not handled again", r2.statusCode === 200 && r2.json().duplicate === true && handled.length === 1);
  const forgedPost = await post("msg_2", clock, body, "v1,AAAA");
  check("E9 a forged delivery is 400 and not handled", forgedPost.statusCode === 400 && handled.length === 1);
  const stale = await post("msg_3", clock - 3600, body);
  check("E10 a replay of an old delivery is 400", stale.statusCode === 400 && handled.length === 1);
  const notEvent = await post("msg_4", clock, '{"hello":"world"}');
  check("E11 a signed body that is not an event is 400 and its id is not claimed", notEvent.statusCode === 400 && (await store.claim("msg_4")) === true);
  await store.release("msg_4");
  failNext = true;
  const r5 = await post("msg_5", clock, body);
  check("E12 a handler failure is 500 and gives the claim back", r5.statusCode === 500 && handled.length === 1);
  const r6 = await post("msg_5", clock, body);
  check("E13 the retry of that delivery is handled", r6.statusCode === 200 && handled.length === 2 && r6.json().ok === true);
  const spaced = JSON.stringify(JSON.parse(body), null, 2);
  const r7 = await post("msg_7", clock, body, sign(SECRET, "msg_7", clock, spaced));
  check("E14 a signature made over differently spaced JSON does not verify the bytes that arrived", r7.statusCode === 400);
  // concurrent duplicates: only one is handled
  const before = handled.length;
  const burst = await Promise.all(Array.from({ length: 10 }, () => post("msg_8", clock, body)));
  check("E15 ten simultaneous copies of one delivery: all answered 200, handled once", burst.every((r) => r.statusCode === 200) && handled.length === before + 1);
  await app.close();
}

jwksServer.close();
jwksServer.closeAllConnections();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
