import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verifies a Svix signed webhook (Clerk sends its webhooks through Svix) by hand, from the
 * "Verifying Webhooks Manually" page: HMAC SHA-256 over `${svix-id}.${svix-timestamp}.${raw body}`
 * with the base64 part of the `whsec_` secret as the key, compared in constant time against every
 * `v1,` signature in the header, with the timestamp checked in both directions.
 * It must be given the raw bytes of the body, never a parsed and re-serialised object.
 */

export type SvixErrorCode = "missing-header" | "bad-secret" | "bad-timestamp" | "timestamp-outside-tolerance" | "no-matching-signature";

export class SvixError extends Error {
  constructor(readonly code: SvixErrorCode) {
    super(code);
    this.name = "SvixError";
  }
}

export interface SvixHeaders {
  "svix-id"?: string | string[];
  "svix-timestamp"?: string | string[];
  "svix-signature"?: string | string[];
}

export interface VerifyOptions {
  /** Seconds either side of now. Svix's own libraries use 5 minutes. */
  toleranceSec?: number;
  /** Current time in seconds, for tests. */
  now?: () => number;
}

const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? (v.length === 1 ? v[0] : undefined) : v);

export function verifySvixSignature(secret: string, rawBody: Buffer | string, headers: SvixHeaders, opts: VerifyOptions = {}): { id: string; timestamp: number } {
  const id = one(headers["svix-id"]);
  const ts = one(headers["svix-timestamp"]);
  const sig = one(headers["svix-signature"]);
  if (!id || !ts || !sig) throw new SvixError("missing-header");

  if (!secret.startsWith("whsec_")) throw new SvixError("bad-secret");
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  if (key.length === 0) throw new SvixError("bad-secret");

  if (!/^\d{1,12}$/.test(ts)) throw new SvixError("bad-timestamp");
  const timestamp = Number(ts);
  const now = (opts.now ?? (() => Math.floor(Date.now() / 1000)))();
  const tolerance = opts.toleranceSec ?? 300;
  if (Math.abs(now - timestamp) > tolerance) throw new SvixError("timestamp-outside-tolerance");

  const body = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  const expected = createHmac("sha256", key)
    .update(Buffer.concat([Buffer.from(`${id}.${ts}.`, "utf8"), body]))
    .digest();

  let matched = false;
  for (const candidate of sig.split(" ")) {
    const comma = candidate.indexOf(",");
    if (comma < 0) continue;
    if (candidate.slice(0, comma) !== "v1") continue; // other versions are ignored, not trusted
    const encoded = candidate.slice(comma + 1);
    // Node's base64 decoder forgives padding, url safe letters, whitespace and trailing junk, so one MAC would have many
    // accepted spellings. Only the canonical 44 character form of a 32 byte digest counts (found by tests/fuzz-svix.ts).
    if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) continue;
    const got = Buffer.from(encoded, "base64");
    // timingSafeEqual needs equal lengths; a wrong length is simply not a match.
    if (got.length === expected.length && timingSafeEqual(got, expected)) matched = true;
  }
  if (!matched) throw new SvixError("no-matching-signature");
  return { id, timestamp };
}
