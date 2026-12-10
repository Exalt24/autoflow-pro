import { SignJWT, jwtVerify, decodeProtectedHeader, errors as joseErrors } from "jose";

/**
 * Signed-token single sign-on for an embedded view. A partner portal's SERVER signs a short token
 * for its own user and one workflow with a secret only it and this API hold (HS256, `kid` = partner id).
 * The embedded page hands that token to POST /embed/session once; the API checks it, burns its `jti`
 * and answers with a 15 minute session token bound to the partner, the user and the workflow.
 * The partner token is never put in a URL: it travels by postMessage and a POST body.
 */

export interface Partner {
  secret: string;
  /** Exact origins (scheme, host, port) allowed to embed the frame and to call the API from a page. */
  origins: string[];
}

export type EmbedErrorCode = "malformed" | "unknown-partner" | "bad-signature" | "expired" | "bad-claim" | "lifetime-too-long" | "replayed" | "session-invalid";

export class EmbedAuthError extends Error {
  constructor(readonly code: EmbedErrorCode) {
    super(code);
    this.name = "EmbedAuthError";
  }
}

export const PARTNER_AUDIENCE = "autoflow-embed";
export const SESSION_AUDIENCE = "autoflow-embed-session";
export const MAX_PARTNER_TOKEN_LIFETIME_SEC = 300;
export const SESSION_LIFETIME_SEC = 15 * 60;

export interface PartnerTokenInput {
  partnerId: string;
  secret: string;
  subject: string;
  workflowId: string;
  now?: number;
  ttlSec?: number;
  jti?: string;
}

/** What the partner's server does. It lives here so the demo and the tests sign exactly as a partner would. */
export async function signPartnerToken(i: PartnerTokenInput): Promise<string> {
  const now = i.now ?? Math.floor(Date.now() / 1000);
  return new SignJWT({ wf: i.workflowId })
    .setProtectedHeader({ alg: "HS256", kid: i.partnerId })
    .setIssuer(i.partnerId)
    .setAudience(PARTNER_AUDIENCE)
    .setSubject(i.subject)
    .setJti(i.jti ?? crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + (i.ttlSec ?? 120))
    .sign(new TextEncoder().encode(i.secret));
}

export interface Session {
  partnerId: string;
  subject: string;
  workflowId: string;
  expiresAt: number;
}

export interface JtiStore {
  /** true when the id was new. One atomic step; ids are kept until `expiresAt` (seconds). */
  claim(jti: string, expiresAt: number, now: number): boolean;
}

export class MemoryJtiStore implements JtiStore {
  private readonly seen = new Map<string, number>();
  claim(jti: string, expiresAt: number, now: number): boolean {
    for (const [k, exp] of this.seen) if (exp <= now) this.seen.delete(k);
    if (this.seen.has(jti)) return false;
    this.seen.set(jti, expiresAt);
    return true;
  }
}

export interface EmbedAuthOptions {
  partners: Record<string, Partner>;
  sessionSecret: string;
  jtis?: JtiStore;
  now?: () => number;
}

export function createEmbedAuth(opts: EmbedAuthOptions) {
  for (const [id, p] of Object.entries(opts.partners)) {
    if (Buffer.byteLength(p.secret) < 32) throw new Error(`partner ${id}: secret must be at least 32 bytes`);
    if (p.origins.length === 0) throw new Error(`partner ${id}: at least one origin is required`);
    for (const o of p.origins) if (new URL(o).origin !== o) throw new Error(`partner ${id}: "${o}" is not an exact origin`);
  }
  if (Buffer.byteLength(opts.sessionSecret) < 32) throw new Error("sessionSecret must be at least 32 bytes");
  const jtis = opts.jtis ?? new MemoryJtiStore();
  const clock = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const sessionKey = new TextEncoder().encode(opts.sessionSecret);

  async function exchange(token: string): Promise<{ session: string; partnerId: string; workflowId: string; expiresAt: number }> {
    let kid: string | undefined;
    try {
      kid = decodeProtectedHeader(token).kid;
    } catch {
      throw new EmbedAuthError("malformed");
    }
    const partner = kid && Object.hasOwn(opts.partners, kid) ? opts.partners[kid]! : undefined;
    if (!kid || !partner) throw new EmbedAuthError("unknown-partner");

    const now = clock();
    let payload;
    try {
      ({ payload } = await jwtVerify(token, new TextEncoder().encode(partner.secret), {
        algorithms: ["HS256"],
        issuer: kid,
        audience: PARTNER_AUDIENCE,
        currentDate: new Date(now * 1000),
        clockTolerance: 5,
        requiredClaims: ["exp", "iat", "jti", "sub", "wf"],
      }));
    } catch (err) {
      if (err instanceof joseErrors.JWTExpired) throw new EmbedAuthError("expired");
      if (err instanceof joseErrors.JWSSignatureVerificationFailed) throw new EmbedAuthError("bad-signature");
      if (err instanceof joseErrors.JWTClaimValidationFailed) throw new EmbedAuthError("bad-claim");
      if (err instanceof joseErrors.JOSEAlgNotAllowed) throw new EmbedAuthError("bad-signature");
      throw new EmbedAuthError("malformed");
    }
    const exp = payload.exp as number;
    const iat = payload.iat as number;
    if (exp - iat > MAX_PARTNER_TOKEN_LIFETIME_SEC) throw new EmbedAuthError("lifetime-too-long");
    if (iat > now + 5) throw new EmbedAuthError("bad-claim");
    if (typeof payload.wf !== "string" || payload.wf === "" || typeof payload.sub !== "string" || payload.sub === "") throw new EmbedAuthError("bad-claim");
    // Burn the id only after every other check passed, so a bad token cannot use up a good one's id.
    if (!jtis.claim(payload.jti as string, exp, now)) throw new EmbedAuthError("replayed");

    const expiresAt = now + SESSION_LIFETIME_SEC;
    const session = await new SignJWT({ p: kid, wf: payload.wf })
      .setProtectedHeader({ alg: "HS256" })
      .setAudience(SESSION_AUDIENCE)
      .setSubject(payload.sub)
      .setIssuedAt(now)
      .setExpirationTime(expiresAt)
      .sign(sessionKey);
    return { session, partnerId: kid, workflowId: payload.wf, expiresAt };
  }

  async function readSession(token: string | undefined): Promise<Session> {
    if (!token) throw new EmbedAuthError("session-invalid");
    try {
      const { payload } = await jwtVerify(token, sessionKey, {
        algorithms: ["HS256"],
        audience: SESSION_AUDIENCE,
        currentDate: new Date(clock() * 1000),
        clockTolerance: 5,
        requiredClaims: ["exp", "sub", "p", "wf"],
      });
      const partnerId = payload.p as string;
      // A partner removed from the config after a session was issued loses it at once.
      if (!Object.hasOwn(opts.partners, partnerId)) throw new EmbedAuthError("session-invalid");
      return { partnerId, subject: payload.sub as string, workflowId: payload.wf as string, expiresAt: payload.exp as number };
    } catch (err) {
      if (err instanceof EmbedAuthError) throw err;
      throw new EmbedAuthError("session-invalid");
    }
  }

  return { exchange, readSession, partners: opts.partners };
}

export type EmbedAuth = ReturnType<typeof createEmbedAuth>;
