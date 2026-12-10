import { createRemoteJWKSet, jwtVerify, errors as joseErrors, type JWTPayload } from "jose";

/**
 * Verifies a Clerk session token on the API side, from the steps on Clerk's "Manual JWT
 * verification" page: check the algorithm, check the signature against the instance's JWKS,
 * check exp and nbf, check azp against the permitted origins (an absent azp is allowed, as the
 * page says), reject a pending session. The JWKS comes from the instance's Frontend API URL
 * plus /.well-known/jwks.json. Nothing here needs the Clerk SDK or a secret key.
 */

export type ClerkAuthErrorCode =
  | "missing-token"
  | "malformed"
  | "bad-algorithm"
  | "bad-signature"
  | "expired"
  | "not-yet-valid"
  | "bad-issuer"
  | "bad-azp"
  | "pending-session"
  | "missing-claim"
  | "keys-unavailable";

export class ClerkAuthError extends Error {
  constructor(
    readonly code: ClerkAuthErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "ClerkAuthError";
  }
}

export interface ClerkSession {
  userId: string;
  sessionId: string;
  issuer: string;
  authorizedParty: string | null;
  /** From the `pla` claim: scope and plan slug, e.g. { scope: "u", slug: "free" }. */
  plan: { scope: "u" | "o"; slug: string } | null;
  /** From the `fea` claim: enabled features, e.g. "o:dashboard". */
  features: ReadonlySet<string>;
  expiresAt: number;
}

export interface ClerkVerifierOptions {
  /** Frontend API URL of the instance, e.g. https://example.clerk.accounts.dev. It is the expected `iss`. */
  issuer: string;
  /** Defaults to `${issuer}/.well-known/jwks.json`. */
  jwksUrl?: string;
  /** Origins allowed to mint tokens for this API. Required: an empty list is refused. */
  authorizedParties: string[];
  /** Seconds of clock skew allowed on exp and nbf. Default 5. */
  clockToleranceSec?: number;
  /** How long a fetched key set is kept, in ms. Default 10 minutes. */
  jwksCacheMs?: number;
  /** Minimum gap between refetches when a token names a key the cache does not hold, in ms. Default 30 seconds. */
  jwksCooldownMs?: number;
  /** Fetch timeout for the key set, in ms. Default 3000. */
  jwksTimeoutMs?: number;
  /** For tests: the current time in seconds. */
  now?: () => number;
}

export function createClerkVerifier(opts: ClerkVerifierOptions) {
  if (opts.authorizedParties.length === 0) {
    throw new Error("authorizedParties must name at least one origin; an open list lets any site mint a token for this API");
  }
  const issuer = opts.issuer.replace(/\/+$/, "");
  const jwks = createRemoteJWKSet(new URL(opts.jwksUrl ?? `${issuer}/.well-known/jwks.json`), {
    cacheMaxAge: opts.jwksCacheMs ?? 10 * 60_000,
    cooldownDuration: opts.jwksCooldownMs ?? 30_000,
    timeoutDuration: opts.jwksTimeoutMs ?? 3000,
  });
  const parties = new Set(opts.authorizedParties);

  async function verify(token: string | undefined | null): Promise<ClerkSession> {
    if (!token) throw new ClerkAuthError("missing-token");

    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, jwks, {
        algorithms: ["RS256"],
        issuer,
        clockTolerance: opts.clockToleranceSec ?? 5,
        ...(opts.now ? { currentDate: new Date(opts.now() * 1000) } : {}),
        requiredClaims: ["exp", "iat", "sub"],
      }));
    } catch (err) {
      throw mapJoseError(err);
    }

    // nbf is optional for jose; Clerk always sends it, and a token without it is not a Clerk session token.
    if (typeof payload.nbf !== "number") throw new ClerkAuthError("missing-claim", "nbf");

    const azp = typeof payload.azp === "string" ? payload.azp : null;
    if (azp !== null && !parties.has(azp)) throw new ClerkAuthError("bad-azp");
    if (payload.sts === "pending") throw new ClerkAuthError("pending-session");
    if (typeof payload.sid !== "string" || payload.sid === "") throw new ClerkAuthError("missing-claim", "sid");

    return {
      userId: payload.sub as string,
      sessionId: payload.sid,
      issuer,
      authorizedParty: azp,
      plan: parsePlan(payload.pla),
      features: new Set(typeof payload.fea === "string" ? payload.fea.split(",").filter(Boolean) : []),
      expiresAt: payload.exp as number,
    };
  }

  return { verify };
}

function parsePlan(value: unknown): ClerkSession["plan"] {
  if (typeof value !== "string") return null;
  // `pla` carries one plan as scope:slug ("u:free"); take the first when a list is sent.
  const first = value.split(",")[0] ?? "";
  const match = /^(u|o):([A-Za-z0-9_-]+)$/.exec(first);
  return match ? { scope: match[1] as "u" | "o", slug: match[2]! } : null;
}

function mapJoseError(err: unknown): ClerkAuthError {
  if (err instanceof joseErrors.JWTExpired) return new ClerkAuthError("expired");
  if (err instanceof joseErrors.JWTClaimValidationFailed) {
    if (err.claim === "iss") return new ClerkAuthError("bad-issuer");
    if (err.claim === "nbf") return new ClerkAuthError("not-yet-valid");
    return new ClerkAuthError("missing-claim", err.claim);
  }
  if (err instanceof joseErrors.JOSEAlgNotAllowed) return new ClerkAuthError("bad-algorithm");
  if (err instanceof joseErrors.JWKSNoMatchingKey || err instanceof joseErrors.JWSSignatureVerificationFailed) {
    return new ClerkAuthError("bad-signature");
  }
  if (err instanceof joseErrors.JWSInvalid || err instanceof joseErrors.JWTInvalid) return new ClerkAuthError("malformed");
  // Network failure, timeout or a key set that is not JSON: fail closed, and say it was the keys.
  return new ClerkAuthError("keys-unavailable");
}

/** The token from `Authorization: Bearer x` or the `__session` cookie, never from a query string. */
export function readSessionToken(headers: { authorization?: string; cookie?: string }): string | null {
  const auth = headers.authorization;
  if (auth) {
    const m = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    return m ? m[1]! : null;
  }
  const cookie = headers.cookie;
  if (cookie) {
    for (const part of cookie.split(";")) {
      const [name, ...rest] = part.trim().split("=");
      if (name === "__session") return rest.join("=") || null;
    }
  }
  return null;
}
