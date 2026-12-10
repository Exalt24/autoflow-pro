// LIFESPAN: permanent
// Open banking connector (src/banking) against a stand-in Plaid server on loopback, written from Plaid's public documentation.
// No Plaid account is held, so nothing here has met the real service; the stand-in is where the contract is pinned.
// Covers: link token and token exchange, the transaction sync cursor loop (pages, mutation restarts, atomic apply, money to
// cents), the API error shape, and webhook verification (ES256 JWT, key fetch, five minute age, body hash) plus the Fastify route.
// Run: npm run test:banking
import http from "node:http";
import { createHash } from "node:crypto";
import Fastify from "fastify";
import { SignJWT, exportJWK, generateKeyPair, type JWK, type KeyLike } from "jose";
import { MemoryLedger, PlaidClient, PlaidError, WebhookError, createWebhookVerifier, syncItem, type PlaidTransaction } from "../src/banking/plaid.js";
import { registerPlaidWebhook } from "../src/banking/plaidFastify.js";

let passed = 0;
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) passed++;
  else failed++;
  if (!ok) console.log(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`);
};

const CLIENT_ID = "client-id-123";
const SECRET = "sandbox-secret-do-not-leak";

// ------------------------------------------------------------------ the stand-in
type Event = { op: "added" | "modified" | "removed"; txn: PlaidTransaction | { transaction_id: string } };
class StandIn {
  events: Event[] = [];
  pageSize = 100;
  syncCalls: (string | null)[] = [];
  keyCalls: string[] = [];
  mutationFailures = 0; // fail this many non-first pages with the mutation error
  failPage2With500 = false;
  loginRequired = false;
  hasMoreForever = false;
  badShape = false;
  lastLink: any = null;
  keys = new Map<string, { jwk: JWK; expiredAt: number | null }>();
  server!: http.Server;
  port = 0;

  txn(id: string, amount: number, over: Partial<PlaidTransaction> = {}): PlaidTransaction {
    return { transaction_id: id, account_id: "acc-1", amount, iso_currency_code: "USD", date: "2026-12-01", name: `Shop ${id}`, pending: false, ...over };
  }
  add(...t: PlaidTransaction[]) { for (const x of t) this.events.push({ op: "added", txn: x }); }
  modify(t: PlaidTransaction) { this.events.push({ op: "modified", txn: t }); }
  remove(id: string) { this.events.push({ op: "removed", txn: { transaction_id: id } }); }

  private reply(res: http.ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  }
  private err(res: http.ServerResponse, type: string, code: string, status = 400) {
    this.reply(res, status, { error_type: type, error_code: code, error_message: `stand-in: ${code}`, request_id: "req-1" });
  }
  handle(req: http.IncomingMessage, res: http.ServerResponse) {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: any;
      try { body = JSON.parse(raw); } catch { return this.err(res, "INVALID_REQUEST", "INVALID_BODY"); }
      if (body.client_id !== CLIENT_ID || body.secret !== SECRET) return this.err(res, "INVALID_INPUT", "INVALID_API_KEYS");
      switch (req.url) {
        case "/link/token/create":
          this.lastLink = body;
          if (!body.client_name || !body.user?.client_user_id || !Array.isArray(body.products) || !Array.isArray(body.country_codes)) return this.err(res, "INVALID_REQUEST", "MISSING_FIELDS");
          return this.reply(res, 200, { link_token: "link-sandbox-abc", expiration: "2026-12-12T00:00:00Z", request_id: "r" });
        case "/item/public_token/exchange":
          if (body.public_token !== "public-sandbox-1") return this.err(res, "INVALID_INPUT", "INVALID_PUBLIC_TOKEN");
          return this.reply(res, 200, { access_token: "access-sandbox-1", item_id: "item-1", request_id: "r" });
        case "/transactions/sync": {
          this.syncCalls.push(body.cursor ?? null);
          if (body.access_token !== "access-sandbox-1") return this.err(res, "INVALID_INPUT", "INVALID_ACCESS_TOKEN");
          if (this.loginRequired) return this.err(res, "ITEM_ERROR", "ITEM_LOGIN_REQUIRED");
          if (this.badShape) return this.reply(res, 200, { added: [], modified: [], removed: [], next_cursor: "x" });
          if (this.hasMoreForever) return this.reply(res, 200, { added: [], modified: [], removed: [], next_cursor: "loop", has_more: true });
          const from = body.cursor ? Number(String(body.cursor).slice(1)) : 0;
          const isFirstPageOfLoop = this.pagesInLoop === 0;
          if (!isFirstPageOfLoop && this.mutationFailures > 0) {
            this.mutationFailures--;
            this.pagesInLoop = 0;
            return this.err(res, "TRANSACTIONS_ERROR", "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION");
          }
          if (!isFirstPageOfLoop && this.failPage2With500) return this.reply(res, 500, { error_type: "API_ERROR", error_code: "INTERNAL_SERVER_ERROR", error_message: "x" });
          const slice = this.events.slice(from, from + Math.min(this.pageSize, body.count ?? 100));
          const end = from + slice.length;
          const out: any = { added: [], modified: [], removed: [], next_cursor: `c${end}`, has_more: end < this.events.length, request_id: "r" };
          for (const e of slice) out[e.op].push(e.txn);
          this.pagesInLoop = out.has_more ? this.pagesInLoop + 1 : 0;
          return this.reply(res, 200, out);
        }
        case "/webhook_verification_key/get": {
          this.keyCalls.push(body.key_id);
          const k = this.keys.get(body.key_id);
          if (!k) return this.err(res, "INVALID_INPUT", "INVALID_WEBHOOK_VERIFICATION_KEY_ID");
          return this.reply(res, 200, { key: { ...k.jwk, expired_at: k.expiredAt, created_at: 1560466150 }, request_id: "r" });
        }
        default:
          return this.err(res, "INVALID_REQUEST", "NOT_FOUND", 404);
      }
    });
  }
  pagesInLoop = 0; // pages served since the loop started; a mutation error needs one already served
  async start() {
    this.server = http.createServer((q, r) => this.handle(q, r));
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as { port: number }).port;
  }
  stop() { this.server.close(); }
  get url() { return `http://127.0.0.1:${this.port}`; }
}

const plaid = new StandIn();
await plaid.start();
const client = new PlaidClient({ clientId: CLIENT_ID, secret: SECRET, baseUrl: plaid.url });
const item = { itemId: "item-1", accessToken: "access-sandbox-1" };
const resetCalls = () => { plaid.syncCalls = []; plaid.pagesInLoop = 0; };

// ================= A. link token, exchange, errors =================
{
  const tok = await client.createLinkToken({ userId: "user-42", clientName: "Autoflow", webhook: "https://example.test/hook" });
  check("A1 a link token is created for the user, with products and a webhook", tok === "link-sandbox-abc" && plaid.lastLink.user.client_user_id === "user-42" && plaid.lastLink.products[0] === "transactions" && plaid.lastLink.webhook === "https://example.test/hook");
  const ex = await client.exchangePublicToken("public-sandbox-1");
  check("A2 a public token is exchanged for an access token and an item id", ex.accessToken === "access-sandbox-1" && ex.itemId === "item-1");
  const bad = await new PlaidClient({ clientId: CLIENT_ID, secret: "wrong-secret-value", baseUrl: plaid.url }).exchangePublicToken("public-sandbox-1").catch((e) => e);
  check("A3 a wrong secret is an api error with Plaid's code and status", bad instanceof PlaidError && bad.kind === "api" && bad.code === "INVALID_API_KEYS" && bad.status === 400);
  check("A4 no error text carries the secret", !String(bad.message).includes("wrong-secret-value") && !String(bad.message).includes(SECRET));
  const badTok = await client.exchangePublicToken("nope").catch((e) => e);
  check("A5 an unknown public token is INVALID_PUBLIC_TOKEN", badTok instanceof PlaidError && badTok.code === "INVALID_PUBLIC_TOKEN");
  const down = await new PlaidClient({ clientId: CLIENT_ID, secret: SECRET, baseUrl: "http://127.0.0.1:1" }).createLinkToken({ userId: "u", clientName: "c" }).catch((e) => e);
  check("A6 an unreachable server is a network error whose text has no URL or body", down instanceof PlaidError && down.kind === "network" && !down.message.includes("127.0.0.1") && !down.message.includes(SECRET));
  check("A7 constructing without credentials throws", (() => { try { new PlaidClient({ clientId: "", secret: "x" }); return false; } catch { return true; } })());
  check("A8 sandbox and production hosts are the documented ones", new PlaidClient({ clientId: "a", secret: "b" }).baseUrl === "https://sandbox.plaid.com" && new PlaidClient({ clientId: "a", secret: "b", env: "production" }).baseUrl === "https://production.plaid.com");
}

// ================= B. the sync loop =================
{
  const store = new MemoryLedger();
  for (let i = 0; i < 250; i++) plaid.add(plaid.txn(`t${i}`, 10 + i / 100, { pending: i % 2 === 0 }));
  resetCalls();
  const r1 = await syncItem(client, store, item);
  check("B1 250 transactions over three pages are pulled and applied once", r1.added === 250 && store.rows.size === 250 && store.applied === 1 && plaid.syncCalls.length === 3, JSON.stringify({ r1, calls: plaid.syncCalls.length }));
  check("B2 the cursor after the last page is stored, and the next call starts from it", (await store.cursor("item-1")) === "c250");
  check("B3 amounts become whole cents: 10.07 is 1007, 10.29 is 1029", store.rows.get("t7")!.cents === 1007 && store.rows.get("t29")!.cents === 1029);

  plaid.add(plaid.txn("n1", 19.99), plaid.txn("n2", -45.5));
  plaid.modify(plaid.txn("t0", 10, { pending: false, name: "Shop t0 posted" }));
  plaid.remove("t1");
  resetCalls();
  const r2 = await syncItem(client, store, item);
  check("B4 a second sync reports what changed: 2 added, 1 modified, 1 removed", r2.added === 2 && r2.modified === 1 && r2.removed === 1, JSON.stringify(r2));
  check("B5 and the ledger shows it: posted name, the removed row gone, negative cents kept", store.rows.get("t0")!.name === "Shop t0 posted" && store.rows.get("t0")!.pending === false && !store.rows.has("t1") && store.rows.get("n2")!.cents === -4550 && store.rows.get("n1")!.cents === 1999 && store.rows.size === 251);
  check("B6 the second sync started from the stored cursor", plaid.syncCalls[0] === "c250", String(plaid.syncCalls[0]));

  resetCalls();
  const before = store.applied;
  const r3 = await syncItem(client, store, item);
  check("B7 nothing new: one call, no rows changed, the cursor is kept", r3.added + r3.modified + r3.removed === 0 && plaid.syncCalls.length === 1 && store.rows.size === 251 && (await store.cursor("item-1")) === "c254" && store.applied === before + 1);

  // a failure on page two leaves the ledger and the cursor untouched
  for (let i = 0; i < 150; i++) plaid.add(plaid.txn(`m${i}`, 5));
  resetCalls();
  const snap = JSON.stringify([...store.rows]);
  const appliedBefore = store.applied;
  plaid.failPage2With500 = true;
  const failed1 = await syncItem(client, store, item).catch((e) => e);
  plaid.failPage2With500 = false;
  check("B8 a failure on page two throws and leaves the ledger and the cursor as they were", failed1 instanceof PlaidError && JSON.stringify([...store.rows]) === snap && store.applied === appliedBefore && (await store.cursor("item-1")) === "c254");

  // a mutation error restarts from the cursor the loop started with
  resetCalls();
  plaid.mutationFailures = 1;
  const r4 = await syncItem(client, store, item);
  const startedFromStored = plaid.syncCalls.filter((c) => c === "c254").length;
  check("B9 a mutation error restarts the whole loop from the starting cursor, not from the page that failed", r4.restarts === 1 && startedFromStored === 2 && r4.added === 150 && store.rows.size === 401, JSON.stringify({ r4, calls: plaid.syncCalls }));
  check("B10 and nothing is applied twice: the rows added are counted once", [...store.rows.keys()].filter((k) => k.startsWith("m")).length === 150);

  // mutation errors that never stop
  plaid.add(plaid.txn("z1", 1), plaid.txn("z2", 2));
  plaid.pageSize = 1;
  resetCalls();
  plaid.mutationFailures = 100;
  const snap2 = JSON.stringify([...store.rows]);
  const failed2 = await syncItem(client, store, item).catch((e) => e);
  plaid.mutationFailures = 0;
  plaid.pageSize = 100;
  check("B11 a mutation error that never clears stops after three restarts and changes nothing", failed2 instanceof PlaidError && failed2.code === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" && JSON.stringify([...store.rows]) === snap2 && plaid.syncCalls.filter((c) => c === "c404").length === 4, `${plaid.syncCalls.length}`);

  // login required
  plaid.loginRequired = true;
  const lr = await syncItem(client, store, item).catch((e) => e);
  plaid.loginRequired = false;
  check("B12 ITEM_LOGIN_REQUIRED is reported as needing a re-link, and is not retried", lr instanceof PlaidError && lr.needsRelink === true && !(new PlaidError("api", "OTHER", "x").needsRelink));

  // shape and loop guards
  plaid.badShape = true;
  const shape = await syncItem(client, store, item).catch((e) => e);
  plaid.badShape = false;
  check("B13 an answer missing has_more is refused as a bad shape", shape instanceof PlaidError && shape.kind === "shape");
  plaid.hasMoreForever = true;
  resetCalls();
  const loop = await syncItem(client, store, item).catch((e) => e);
  plaid.hasMoreForever = false;
  check("B14 a server that never says has_more is false is stopped at the page cap", loop instanceof PlaidError && loop.code === "TOO_MANY_PAGES" && plaid.syncCalls.length === 500, String(plaid.syncCalls.length));

  const bogus = new MemoryLedger();
  const nan = await bogus.apply("i", { added: [plaid.txn("x", Number.NaN)], modified: [], removed: [] }, "c").catch((e) => e);
  check("B15 a transaction without a real amount is refused, not stored as zero", nan instanceof PlaidError && nan.code === "BAD_AMOUNT");

  // now the rest of the events drain normally
  resetCalls();
  const r5 = await syncItem(client, store, item);
  check("B16 after all that, a clean sync catches up", r5.added === 2 && store.rows.has("z2"));
}

// ================= C. webhooks =================
const keyPair = async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  return { publicKey, privateKey, jwk: { ...(await exportJWK(publicKey)), alg: "ES256", use: "sig" } as JWK };
};
const K1 = await keyPair();
const K_OTHER = await keyPair();
plaid.keys.set("kid-live", { jwk: { ...K1.jwk, kid: "kid-live" }, expiredAt: null });
plaid.keys.set("kid-old", { jwk: { ...K1.jwk, kid: "kid-old" }, expiredAt: 1560466150 });

const NOW = Math.floor(Date.now() / 1000);
const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const sign = async (body: string | Buffer, over: { kid?: string | null; alg?: string; iat?: number; hash?: string | null; key?: KeyLike | Uint8Array } = {}) => {
  const payload: Record<string, unknown> = over.hash === null ? {} : { request_body_sha256: over.hash ?? sha(body) };
  const header: Record<string, unknown> = { alg: over.alg ?? "ES256", typ: "JWT" };
  if (over.kid !== null) header.kid = over.kid ?? "kid-live";
  return new SignJWT(payload).setProtectedHeader(header as never).setIssuedAt(over.iat ?? NOW).sign(over.key ?? K1.privateKey);
};
const BODY = JSON.stringify({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: "item-1" }, null, 2);
const code = async (verify: ReturnType<typeof createWebhookVerifier>, body: string | Buffer, header: string | undefined) => {
  try {
    await verify(body as Buffer, header);
    return "ok";
  } catch (e) {
    return e instanceof WebhookError ? e.code : `other:${String(e)}`;
  }
};
{
  const verify = createWebhookVerifier(client, () => NOW);
  check("C1 a correctly signed webhook with a fresh timestamp and the right body hash passes (positive control)", (await code(verify, BODY, await sign(BODY))) === "ok");
  check("C2 no header", (await code(verify, BODY, undefined)) === "no-header");
  check("C3 a header that is not a JWT", (await code(verify, BODY, "not.a.jwt")) === "bad-signature" && (await code(verify, BODY, "garbage")) === "bad-signature");
  check("C4 the body changed by one character", (await code(verify, BODY.replace("item-1", "item-2"), await sign(BODY))) === "body-mismatch");
  check("C5 the same JSON with different whitespace (the hash covers exact bytes)", (await code(verify, JSON.stringify(JSON.parse(BODY)), await sign(BODY))) === "body-mismatch");
  const hs = await new SignJWT({ request_body_sha256: sha(BODY) }).setProtectedHeader({ alg: "HS256", kid: "kid-live" }).setIssuedAt(NOW).sign(new TextEncoder().encode("s".repeat(40)));
  check("C6 HS256 is refused before any key is fetched", (await code(verify, BODY, hs)) === "bad-alg");
  const none = `${Buffer.from('{"alg":"none","kid":"kid-live"}').toString("base64url")}.${Buffer.from(JSON.stringify({ iat: NOW, request_body_sha256: sha(BODY) })).toString("base64url")}.`;
  check("C7 alg none", (await code(verify, BODY, none)) === "bad-alg");
  check("C8 no kid in the header", (await code(verify, BODY, await sign(BODY, { kid: null }))) === "no-kid");
  check("C9 a kid Plaid does not know", (await code(verify, BODY, await sign(BODY, { kid: "kid-unknown" }))) === "unknown-key");
  check("C10 a key that has been retired", (await code(verify, BODY, await sign(BODY, { kid: "kid-old" }))) === "key-expired");
  check("C11 signed by a different key than the one served for that kid", (await code(verify, BODY, await sign(BODY, { key: K_OTHER.privateKey }))) === "bad-signature");
  check("C12 a webhook five minutes and one second old", (await code(verify, BODY, await sign(BODY, { iat: NOW - 301 }))) === "stale");
  check("C13 a webhook four minutes old is fine", (await code(verify, BODY, await sign(BODY, { iat: NOW - 240 }))) === "ok");
  check("C14 a webhook stamped ten minutes in the future", (await code(verify, BODY, await sign(BODY, { iat: NOW + 600 }))) === "stale");
  check("C15 no body hash in the token", (await code(verify, BODY, await sign(BODY, { hash: null }))) === "no-hash");
  check("C16 a hash in capitals or the wrong length", (await code(verify, BODY, await sign(BODY, { hash: sha(BODY).toUpperCase() }))) === "no-hash" && (await code(verify, BODY, await sign(BODY, { hash: "abc" }))) === "no-hash");
  check("C17 a Buffer body is hashed by bytes, so a multi-byte character matches", (await code(verify, Buffer.from('{"name":"café"}', "utf8"), await sign(Buffer.from('{"name":"café"}', "utf8")))) === "ok");
  plaid.keyCalls = [];
  const v2 = createWebhookVerifier(client, () => NOW);
  for (let i = 0; i < 3; i++) await code(v2, BODY, await sign(BODY));
  check("C18 the key is fetched once and reused for the next webhooks", plaid.keyCalls.length === 1, String(plaid.keyCalls.length));
  plaid.keyCalls = [];
  const v3 = createWebhookVerifier(client, () => NOW);
  await code(v3, BODY, await sign(BODY, { kid: "kid-unknown" }));
  await code(v3, BODY, await sign(BODY, { kid: "kid-unknown" }));
  check("C19 an unknown kid is not cached as good", plaid.keyCalls.length === 2);

  // every combination of six faults against a model
  let worlds = 0;
  let wrong = 0;
  for (const sigOk of [true, false])
    for (const algOk of [true, false])
      for (const fresh of [true, false])
        for (const hashOk of [true, false])
          for (const keyLive of [true, false])
            for (const kidKnown of [true, false]) {
              const kid = !kidKnown ? "kid-unknown" : keyLive ? "kid-live" : "kid-old";
              let header: string;
              if (!algOk) header = await new SignJWT({ request_body_sha256: sha(BODY) }).setProtectedHeader({ alg: "HS256", kid }).setIssuedAt(NOW).sign(new TextEncoder().encode("s".repeat(40)));
              else header = await sign(BODY, { kid, iat: fresh ? NOW : NOW - 3600, hash: hashOk ? sha(BODY) : sha("other"), key: sigOk ? K1.privateKey : K_OTHER.privateKey });
              const accepted = (await code(createWebhookVerifier(client, () => NOW), BODY, header)) === "ok";
              const expected = sigOk && algOk && fresh && hashOk && keyLive && kidKnown;
              worlds++;
              if (accepted !== expected) wrong++;
            }
  console.log(`C20 worlds: ${worlds}`);
  check(`C20 ${worlds} combinations of six faults: a webhook passes exactly when none is present`, wrong === 0, `${wrong} wrong`);
}

// ================= D. the route =================
{
  const store = new MemoryLedger();
  const fresh = new StandIn();
  await fresh.start();
  fresh.keys.set("kid-live", { jwk: { ...K1.jwk, kid: "kid-live" }, expiredAt: null });
  fresh.add(fresh.txn("w1", 3.5), fresh.txn("w2", 4.25));
  const c2 = new PlaidClient({ clientId: CLIENT_ID, secret: SECRET, baseUrl: fresh.url });
  const app = Fastify();
  registerPlaidWebhook(app, {
    path: "/webhooks/plaid",
    verify: createWebhookVerifier(c2, () => NOW),
    client: c2,
    store,
    accessTokenFor: async (id) => (id === "item-1" ? "access-sandbox-1" : null),
  });
  await app.ready();
  const send = async (body: string, header: string | undefined) =>
    app.inject({ method: "POST", url: "/webhooks/plaid", headers: { "content-type": "application/json", ...(header ? { "plaid-verification": header } : {}) }, payload: body });
  const ok = await send(BODY, await sign(BODY));
  check("D1 a verified SYNC_UPDATES_AVAILABLE webhook runs the sync and reports it", ok.statusCode === 200 && ok.json().added === 2 && store.rows.size === 2);
  const callsBefore = fresh.syncCalls.length;
  const tampered = await send(BODY.replace("item-1", "item-2"), await sign(BODY));
  const unsigned = await send(BODY, undefined);
  check("D2 a tampered or unsigned webhook is 401 and starts no sync", tampered.statusCode === 401 && unsigned.statusCode === 401 && fresh.syncCalls.length === callsBefore);
  const other = JSON.stringify({ webhook_type: "ITEM", webhook_code: "PENDING_EXPIRATION", item_id: "item-1" });
  const ig = await send(other, await sign(other));
  check("D3 a verified webhook of another kind is acknowledged and ignored", ig.statusCode === 200 && ig.json().ignored === true && fresh.syncCalls.length === callsBefore);
  const unk = JSON.stringify({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: "item-9" });
  check("D4 an item we hold no token for is 404", (await send(unk, await sign(unk))).statusCode === 404);
  const junk = "not json at all";
  check("D5 a correctly signed body that is not JSON is 400", (await send(junk, await sign(junk))).statusCode === 400);
  const noWh = await send(BODY, await sign(BODY, { iat: NOW - 1000 }));
  check("D6 a signed but old webhook is 401", noWh.statusCode === 401 && noWh.json().error === "stale");
  await app.close();
  fresh.stop();
}

plaid.stop();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
