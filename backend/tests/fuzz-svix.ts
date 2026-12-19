// LIFESPAN: permanent
// Seeded fuzz harness for the Svix webhook signature check (src/auth/svix.ts).
// It builds valid signed deliveries, mutates them in many ways, and compares verifySvixSignature with a second,
// strict verifier written separately in this file. A difference in either direction is a finding.
// Three properties: a valid delivery is always accepted, the real check and the strict one agree on every mutant,
// and the real check only ever throws SvixError.
// Run: npm run test:fuzz-svix   (FUZZ_SEED and FUZZ_RUNS override the defaults)
import { createHmac, randomBytes } from "node:crypto";
import { SvixError, verifySvixSignature, type SvixHeaders } from "../src/auth/svix.js";

const SEED = Number(process.env.FUZZ_SEED ?? 20261219);
const RUNS = Number(process.env.FUZZ_RUNS ?? 30000);

function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = prng(SEED);
const int = (n: number) => Math.floor(rnd() * n);
const pick = <T>(xs: T[]): T => xs[int(xs.length)];

interface Case {
  secret: string;
  id: string;
  ts: string;
  body: Buffer;
  sig: string | string[] | undefined;
  idH: string | string[] | undefined;
  tsH: string | string[] | undefined;
  now: number;
}

const hmac = (secret: string, id: string, ts: string, body: Buffer) =>
  createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
    .update(Buffer.concat([Buffer.from(`${id}.${ts}.`, "utf8"), body]))
    .digest();

const single = (v: string | string[] | undefined) => (Array.isArray(v) ? (v.length === 1 ? v[0] : undefined) : v);

// The strict verifier: canonical base64 only, one space between signatures, version exactly "v1".
function strict(c: Case): boolean {
  const id = single(c.idH);
  const ts = single(c.tsH);
  const sig = single(c.sig);
  if (!id || !ts || !sig) return false;
  if (!/^\d{1,12}$/.test(ts)) return false;
  if (Math.abs(c.now - Number(ts)) > 300) return false;
  const want = hmac(c.secret, id, ts, c.body).toString("base64");
  for (const part of sig.split(" ")) {
    const m = /^v1,([A-Za-z0-9+/]{43}=)$/.exec(part);
    if (m && m[1] === want) return true;
  }
  return false;
}

function real(c: Case): { ok: boolean; crash?: string } {
  const headers: SvixHeaders = { "svix-id": c.idH, "svix-timestamp": c.tsH, "svix-signature": c.sig };
  try {
    verifySvixSignature(c.secret, c.body, headers, { now: () => c.now });
    return { ok: true };
  } catch (err) {
    if (err instanceof SvixError) return { ok: false };
    return { ok: false, crash: String(err) };
  }
}

function fresh(): Case {
  const secret = "whsec_" + randomBytes(24).toString("base64");
  const id = "msg_" + randomBytes(8).toString("hex");
  const now = 1_780_000_000 + int(1000);
  const ts = String(now - int(200));
  const body = Buffer.from(JSON.stringify({ type: pick(["user.created", "user.updated", "user.deleted"]), data: { id: "user_" + int(1e6), name: pick(["Ana", "Zoë", "日本", "a\u0000b", ""]) } }));
  const sig = "v1," + hmac(secret, id, ts, body).toString("base64");
  return { secret, id, ts, body, sig, idH: id, tsH: ts, now };
}

const resign = (c: Case) => ((c.sig = "v1," + hmac(c.secret, single(c.idH) ?? "", single(c.tsH) ?? "", c.body).toString("base64")), c);
const sg = (c: Case) => single(c.sig) ?? "";
const b64 = (c: Case) => sg(c).slice(3);

type Mutation = [string, (c: Case) => void];
const mutations: Mutation[] = [
  ["flip a body byte", (c) => { if (c.body.length) c.body[int(c.body.length)] ^= 1 << int(8); }],
  ["change the id", (c) => { c.idH = single(c.idH) + "x"; }],
  ["change the timestamp by one", (c) => { c.tsH = String(Number(c.ts) + 1); }],
  ["timestamp 301 seconds old, re-signed", (c) => { c.tsH = String(c.now - 301); resign(c); }],
  ["timestamp 300 seconds old, re-signed", (c) => { c.tsH = String(c.now - 300); resign(c); }],
  ["timestamp 301 seconds ahead, re-signed", (c) => { c.tsH = String(c.now + 301); resign(c); }],
  ["timestamp with leading zeros, re-signed", (c) => { c.tsH = "000" + c.ts; resign(c); }],
  ["timestamp with a plus sign, re-signed", (c) => { c.tsH = "+" + c.ts; resign(c); }],
  ["timestamp with a space, re-signed", (c) => { c.tsH = " " + c.ts; resign(c); }],
  ["timestamp in exponent form, re-signed", (c) => { c.tsH = "1.78e9"; resign(c); }],
  ["timestamp with fullwidth digits, re-signed", (c) => { c.tsH = c.ts.replace(/\d/g, (d) => String.fromCharCode(0xff10 + Number(d))); resign(c); }],
  ["timestamp of 13 digits, re-signed", (c) => { c.tsH = c.ts + "000"; resign(c); }],
  ["negative timestamp, re-signed", (c) => { c.tsH = "-" + c.ts; resign(c); }],
  ["empty id, re-signed", (c) => { c.idH = ""; resign(c); }],
  ["id with a dot, re-signed", (c) => { c.idH = "msg.1"; resign(c); }],
  ["version v1a", (c) => { c.sig = "v1a," + b64(c); }],
  ["version V1", (c) => { c.sig = "V1," + b64(c); }],
  ["version v2", (c) => { c.sig = "v2," + b64(c); }],
  ["semicolon in place of the comma", (c) => { c.sig = "v1;" + b64(c); }],
  ["no version", (c) => { c.sig = b64(c); }],
  ["url safe alphabet", (c) => { c.sig = "v1," + b64(c).replace(/\+/g, "-").replace(/\//g, "_"); }],
  ["padding removed", (c) => { c.sig = "v1," + b64(c).replace(/=+$/, ""); }],
  ["junk after the padding", (c) => { c.sig = "v1," + b64(c) + "AAAA"; }],
  ["newline inside the signature", (c) => { const s = b64(c); c.sig = "v1," + s.slice(0, 10) + "\n" + s.slice(10); }],
  ["trailing newline", (c) => { c.sig = sg(c) + "\n"; }],
  ["tab separated signatures", (c) => { c.sig = "v1,AAAA\t" + sg(c); }],
  ["valid signature second, after a wrong one", (c) => { c.sig = "v1," + randomBytes(32).toString("base64") + " " + sg(c); }],
  ["valid signature first, then a wrong one", (c) => { c.sig = sg(c) + " v1," + randomBytes(32).toString("base64"); }],
  ["double space between signatures", (c) => { c.sig = "v1,AAAA  " + sg(c); }],
  ["truncated signature", (c) => { c.sig = sg(c).slice(0, -4); }],
  ["comma only", (c) => { c.sig = ","; }],
  ["empty signature header", (c) => { c.sig = ""; }],
  ["signature header missing", (c) => { c.sig = undefined; }],
  ["id header missing", (c) => { c.idH = undefined; }],
  ["timestamp header missing", (c) => { c.tsH = undefined; }],
  ["signature header given twice", (c) => { c.sig = [sg(c), sg(c)]; }],
  ["signature header as a one item list", (c) => { c.sig = [sg(c)]; }],
  ["signature header as an empty list", (c) => { c.sig = []; }],
  ["body replaced with a re-serialised copy", (c) => { try { c.body = Buffer.from(JSON.stringify(JSON.parse(c.body.toString("utf8")), null, 1)); } catch { c.body = Buffer.from(c.body.toString("utf8") + " "); } }],
  ["body with a byte order mark", (c) => { c.body = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), c.body]); }],
  ["empty body, re-signed", (c) => { c.body = Buffer.alloc(0); resign(c); }],
];

let valid = 0;
let validAccepted = 0;
let crashes = 0;
const diffs = new Map<string, { count: number; realOk: boolean; example: string }>();

for (let i = 0; i < RUNS; i++) {
  const c = fresh();
  const names: string[] = [];
  const n = int(4); // 0 means an untouched valid delivery
  for (let k = 0; k < n; k++) {
    const [name, fn] = pick(mutations);
    names.push(name);
    fn(c);
  }
  const want = strict(c);
  const got = real(c);
  if (got.crash) {
    crashes++;
    console.log(`CRASH after [${names.join(" + ")}]: ${got.crash}`);
    continue;
  }
  if (n === 0) {
    valid++;
    if (got.ok) validAccepted++;
  }
  if (got.ok !== want) {
    const key = names.join(" + ");
    const seen = diffs.get(key);
    if (seen) seen.count++;
    else diffs.set(key, { count: 1, realOk: got.ok, example: `sig=${JSON.stringify(c.sig)}`.slice(0, 140) });
  }
}

console.log(`seed ${SEED}, ${RUNS} runs, ${valid} untouched valid deliveries, ${validAccepted} accepted, ${crashes} crashes`);
const byFirst = new Map<string, { count: number; realOk: boolean; example: string }>();
for (const [key, v] of diffs) {
  const first = key.split(" + ").length === 1 ? key : key;
  byFirst.set(first, v);
}
const sorted = [...diffs.entries()].sort((a, b) => b[1].count - a[1].count);
for (const [key, v] of sorted.slice(0, 12)) {
  console.log(`DIFFERENCE x${v.count}: [${key}] real check says ${v.realOk ? "accept" : "reject"}, strict check says the opposite. ${v.example}`);
}
const totalDiffs = [...diffs.values()].reduce((s, v) => s + v.count, 0);
console.log(`${totalDiffs} differences in ${diffs.size} distinct mutation combinations`);
if (validAccepted !== valid || crashes > 0 || totalDiffs > 0) {
  console.log("FUZZ FAILED");
  process.exit(1);
}
console.log("FUZZ PASSED");
