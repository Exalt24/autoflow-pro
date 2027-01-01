import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const keyFrom = (secret: string): Buffer => createHash("sha256").update(secret).digest();

/** AES-256-GCM, so a copy of the table alone gives nobody a usable refresh token. */
export function encrypt(plain: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFrom(secret), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString("base64url")).join(".");
}

export function decrypt(sealed: string, secret: string): string {
  const [iv, tag, data] = sealed.split(".").map((p) => Buffer.from(p, "base64url"));
  const decipher = createDecipheriv("aes-256-gcm", keyFrom(secret), iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

const mac = (data: string, secret: string) => createHmac("sha256", keyFrom(secret)).update(data).digest();

/** The OAuth `state`: which user started the connection, signed and short lived. */
export function signState(userId: string, secret: string, now = Date.now()): string {
  const data = Buffer.from(`${userId}|${now + 10 * 60_000}`).toString("base64url");
  return `${data}.${mac(data, secret).toString("base64url")}`;
}

export function readState(state: string, secret: string, now = Date.now()): string | null {
  const [data, signature] = state.split(".");
  if (!data || !signature) return null;
  const given = Buffer.from(signature, "base64url");
  const wanted = mac(data, secret);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null;
  const [userId, expires] = Buffer.from(data, "base64url").toString().split("|");
  return Number(expires) > now ? userId : null;
}
