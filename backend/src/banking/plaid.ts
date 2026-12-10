// Open banking over a Plaid-style API: link token, public token exchange, cursor-based transaction sync, webhook verification.
// Written from Plaid's public documentation and run only against the stand-in server in tests/test-banking.ts; no Plaid account is held.
// What it relies on, from the docs: POST bodies carry client_id and secret; an error is a 400 with error_type, error_code and
// error_message; /transactions/sync pages with next_cursor and has_more, and a failed page means the whole loop restarts from the
// cursor the loop started with; a webhook carries an ES256 JWT in Plaid-Verification whose payload holds iat and request_body_sha256.
import { createHash, timingSafeEqual } from "node:crypto";
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from "jose";

export class PlaidError extends Error {
  constructor(
    readonly kind: "api" | "network" | "shape",
    readonly code: string,
    message: string,
    readonly status = 0,
  ) {
    super(message);
    this.name = "PlaidError";
  }
  /** The user has to go through Link's update mode again; retrying the call cannot fix it. */
  get needsRelink() {
    return this.code === "ITEM_LOGIN_REQUIRED";
  }
}

export type PlaidTransaction = {
  transaction_id: string;
  account_id: string;
  amount: number;
  iso_currency_code: string | null;
  date: string;
  name: string;
  pending: boolean;
};
export type SyncPage = {
  added: PlaidTransaction[];
  modified: PlaidTransaction[];
  removed: { transaction_id: string }[];
  next_cursor: string;
  has_more: boolean;
};

const ENV_URLS = { sandbox: "https://sandbox.plaid.com", production: "https://production.plaid.com" } as const;

export class PlaidClient {
  readonly baseUrl: string;
  constructor(
    private readonly opts: {
      clientId: string;
      secret: string;
      env?: keyof typeof ENV_URLS;
      baseUrl?: string; // a stand-in server in tests
      fetch?: typeof fetch;
      timeoutMs?: number;
    },
  ) {
    if (!opts.clientId || !opts.secret) throw new Error("clientId and secret are required");
    this.baseUrl = (opts.baseUrl ?? ENV_URLS[opts.env ?? "sandbox"]).replace(/\/$/, "");
  }

  async call<T>(path: string, body: Record<string, unknown>): Promise<T> {
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: this.opts.clientId, secret: this.opts.secret, ...body }),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15000),
      });
    } catch {
      // The message never carries the URL or body: the body holds the secret.
      throw new PlaidError("network", "NETWORK", `could not reach Plaid for ${path}`);
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new PlaidError("shape", "BAD_BODY", `${path} answered ${res.status} with a body that is not JSON`, res.status);
    }
    if (!res.ok) {
      const e = json as { error_code?: unknown; error_message?: unknown };
      const code = typeof e?.error_code === "string" ? e.error_code : `HTTP_${res.status}`;
      throw new PlaidError("api", code, `${path} refused: ${code}`, res.status);
    }
    return json as T;
  }

  async createLinkToken(input: { userId: string; clientName: string; products?: string[]; webhook?: string }): Promise<string> {
    const out = await this.call<{ link_token?: unknown }>("/link/token/create", {
      client_name: input.clientName,
      language: "en",
      country_codes: ["US"],
      user: { client_user_id: input.userId },
      products: input.products ?? ["transactions"],
      ...(input.webhook ? { webhook: input.webhook } : {}),
    });
    if (typeof out.link_token !== "string" || !out.link_token) throw new PlaidError("shape", "BAD_BODY", "no link_token in the answer");
    return out.link_token;
  }

  async exchangePublicToken(publicToken: string): Promise<{ accessToken: string; itemId: string }> {
    const out = await this.call<{ access_token?: unknown; item_id?: unknown }>("/item/public_token/exchange", { public_token: publicToken });
    if (typeof out.access_token !== "string" || typeof out.item_id !== "string") throw new PlaidError("shape", "BAD_BODY", "exchange answer is incomplete");
    return { accessToken: out.access_token, itemId: out.item_id };
  }

  async transactionsSync(accessToken: string, cursor: string | null, count = 100): Promise<SyncPage> {
    const out = await this.call<Partial<SyncPage>>("/transactions/sync", { access_token: accessToken, ...(cursor ? { cursor } : {}), count });
    if (!Array.isArray(out.added) || !Array.isArray(out.modified) || !Array.isArray(out.removed) || typeof out.next_cursor !== "string" || typeof out.has_more !== "boolean") {
      throw new PlaidError("shape", "BAD_BODY", "sync answer is incomplete");
    }
    return out as SyncPage;
  }

  async webhookKey(kid: string): Promise<{ jwk: JWK; expiredAt: number | null }> {
    const out = await this.call<{ key?: JWK & { expired_at?: number | null } }>("/webhook_verification_key/get", { key_id: kid });
    if (!out.key || typeof out.key !== "object") throw new PlaidError("shape", "BAD_BODY", "no key in the answer");
    return { jwk: out.key, expiredAt: out.key.expired_at ?? null };
  }
}

// ------------------------------------------------------------------ the ledger and the sync loop

export interface LedgerStore {
  cursor(itemId: string): Promise<string | null>;
  /** Applies one finished update and moves the cursor, atomically. */
  apply(itemId: string, update: { added: PlaidTransaction[]; modified: PlaidTransaction[]; removed: string[] }, nextCursor: string): Promise<void>;
}

export class MemoryLedger implements LedgerStore {
  readonly rows = new Map<string, { itemId: string; accountId: string; cents: number; currency: string | null; date: string; name: string; pending: boolean }>();
  private readonly cursors = new Map<string, string>();
  applied = 0;
  async cursor(itemId: string) {
    return this.cursors.get(itemId) ?? null;
  }
  async apply(itemId: string, u: { added: PlaidTransaction[]; modified: PlaidTransaction[]; removed: string[] }, nextCursor: string) {
    for (const t of [...u.added, ...u.modified]) {
      if (!Number.isFinite(t.amount)) throw new PlaidError("shape", "BAD_AMOUNT", "a transaction has no usable amount");
      this.rows.set(t.transaction_id, { itemId, accountId: t.account_id, cents: Math.round(t.amount * 100), currency: t.iso_currency_code, date: t.date, name: t.name, pending: t.pending });
    }
    for (const id of u.removed) this.rows.delete(id);
    this.cursors.set(itemId, nextCursor);
    this.applied++;
  }
}

const MAX_PAGES = 500;
const MAX_RESTARTS = 3;

/**
 * Pulls every pending update for one item and applies it once. Pages are held in memory and written only when has_more is false, so
 * a failure half way leaves the ledger and the cursor exactly as they were. A page that fails with a mutation error restarts the
 * loop from the cursor it started with, as the docs require, and never retries the single page.
 */
export async function syncItem(client: PlaidClient, store: LedgerStore, item: { itemId: string; accessToken: string }): Promise<{ added: number; modified: number; removed: number; restarts: number }> {
  const startCursor = await store.cursor(item.itemId);
  for (let restarts = 0; ; restarts++) {
    const added: PlaidTransaction[] = [];
    const modified: PlaidTransaction[] = [];
    const removed: string[] = [];
    let cursor = startCursor;
    try {
      for (let page = 0; ; page++) {
        if (page >= MAX_PAGES) throw new PlaidError("shape", "TOO_MANY_PAGES", "more pages than any real account holds");
        const p = await client.transactionsSync(item.accessToken, cursor);
        added.push(...p.added);
        modified.push(...p.modified);
        removed.push(...p.removed.map((r) => r.transaction_id));
        cursor = p.next_cursor;
        if (!p.has_more) break;
      }
    } catch (err) {
      if (err instanceof PlaidError && err.code === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" && restarts < MAX_RESTARTS) continue;
      throw err;
    }
    await store.apply(item.itemId, { added, modified, removed }, cursor as string);
    return { added: added.length, modified: modified.length, removed: removed.length, restarts };
  }
}

// ------------------------------------------------------------------ webhook verification

export class WebhookError extends Error {
  constructor(readonly code: "no-header" | "bad-alg" | "no-kid" | "unknown-key" | "key-expired" | "bad-signature" | "stale" | "no-hash" | "body-mismatch") {
    super(`plaid webhook refused: ${code}`);
  }
}

export const WEBHOOK_MAX_AGE_SEC = 300;

export function createWebhookVerifier(client: Pick<PlaidClient, "webhookKey">, now: () => number = () => Math.floor(Date.now() / 1000)) {
  const keys = new Map<string, JWK>();
  return async function verify(rawBody: Buffer | string, header: string | undefined): Promise<void> {
    if (!header) throw new WebhookError("no-header");
    let protectedHeader;
    try {
      protectedHeader = decodeProtectedHeader(header);
    } catch {
      throw new WebhookError("bad-signature");
    }
    if (protectedHeader.alg !== "ES256") throw new WebhookError("bad-alg");
    const kid = protectedHeader.kid;
    if (typeof kid !== "string" || !kid) throw new WebhookError("no-kid");
    let jwk = keys.get(kid);
    if (!jwk) {
      let fetched;
      try {
        fetched = await client.webhookKey(kid);
      } catch {
        throw new WebhookError("unknown-key");
      }
      if (fetched.expiredAt !== null) throw new WebhookError("key-expired");
      jwk = fetched.jwk;
      keys.set(kid, jwk);
    }
    let payload;
    try {
      const key = await importJWK(jwk, "ES256");
      ({ payload } = await jwtVerify(header, key, { algorithms: ["ES256"], clockTolerance: 5 }));
    } catch {
      throw new WebhookError("bad-signature");
    }
    if (typeof payload.iat !== "number" || now() - payload.iat > WEBHOOK_MAX_AGE_SEC || payload.iat - now() > 5) throw new WebhookError("stale");
    const claimed = payload.request_body_sha256;
    if (typeof claimed !== "string" || !/^[0-9a-f]{64}$/.test(claimed)) throw new WebhookError("no-hash");
    const actual = createHash("sha256").update(rawBody).digest();
    if (!timingSafeEqual(actual, Buffer.from(claimed, "hex"))) throw new WebhookError("body-mismatch");
  };
}
