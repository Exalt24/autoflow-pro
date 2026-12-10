// LIFESPAN: permanent
// Mutation check for src/banking: break one guard, run tests/test-banking.ts, require it to go red, restore the file byte for byte.
// Not mutated: the `algorithms: ["ES256"]` option of jwtVerify. The header's alg is refused before any key is fetched, and importJWK(jwk, "ES256")
// yields an EC key that jose will not verify an HMAC or RSA token with, so removing the option changes no reachable result.
// Run: npm run test:banking-mutants
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = { plaid: join(root, "src/banking/plaid.ts"), route: join(root, "src/banking/plaidFastify.ts") };
const originals = Object.fromEntries(Object.entries(files).map(([k, p]) => [k, readFileSync(p, "utf8")]));

const mutants = [
  ["plaid", "secret goes into the error text", 'throw new PlaidError("network", "NETWORK", `could not reach Plaid for ${path}`);', 'throw new PlaidError("network", "NETWORK", `could not reach ${this.baseUrl}${path} with ${JSON.stringify(body)}`);'],
  ["plaid", "client id and secret not sent", "body: JSON.stringify({ client_id: this.opts.clientId, secret: this.opts.secret, ...body }),", "body: JSON.stringify({ ...body }),"],
  ["plaid", "api errors lose their code", 'const code = typeof e?.error_code === "string" ? e.error_code : `HTTP_${res.status}`;', "const code = `HTTP_${res.status}`;"],
  ["plaid", "a non-2xx answer is accepted", "if (!res.ok) {", "if (false) {"],
  ["plaid", "link token has no user id", "user: { client_user_id: input.userId },", ""],
  ["plaid", "webhook url dropped from link token", '...(input.webhook ? { webhook: input.webhook } : {}),', ""],
  ["plaid", "sync ignores the cursor", '...(cursor ? { cursor } : {}), count', "count"],
  ["plaid", "sync answer shape not checked", "typeof out.has_more !== \"boolean\"", "false"],
  ["plaid", "cursor not carried between pages", "        cursor = p.next_cursor;\n", ""],
  ["plaid", "pages not accumulated: modified lost", "        modified.push(...p.modified);\n", ""],
  ["plaid", "removed rows kept", "        removed.push(...p.removed.map((r) => r.transaction_id));\n", ""],
  ["plaid", "stops after one page", "if (!p.has_more) break;", "break;"],
  ["plaid", "no page cap", "if (page >= MAX_PAGES) throw", "if (false) throw"],
  // A second pair of anchors in the sixth slot is applied after the first: the break needs two edits in one file.
  ["plaid", "mutation error resumes from the failed page, not the first cursor", "const startCursor = await store.cursor(item.itemId);", "let startCursor = await store.cursor(item.itemId);", [["err.code === \"TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION\" && restarts < MAX_RESTARTS) continue;", "err.code === \"TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION\" && restarts < MAX_RESTARTS) { startCursor = cursor; continue; }"]]],
  ["plaid", "mutation restarts never end", "restarts < MAX_RESTARTS", "true"],
  ["plaid", "pages written as they arrive", "        added.push(...p.added);\n", "        added.push(...p.added);\n        await store.apply(item.itemId, { added: p.added, modified: [], removed: [] }, p.next_cursor);\n"],
  ["plaid", "amounts truncated, not rounded", "cents: Math.round(t.amount * 100)", "cents: Math.trunc(t.amount * 100)"],
  ["plaid", "a missing amount stored as zero", "if (!Number.isFinite(t.amount)) throw", "if (false) throw"],
  ["plaid", "removed rows not deleted from the ledger", "for (const id of u.removed) this.rows.delete(id);", ""],
  ["plaid", "relink not detected", 'return this.code === "ITEM_LOGIN_REQUIRED";', "return false;"],
  ["plaid", "any algorithm accepted", 'if (protectedHeader.alg !== "ES256") throw new WebhookError("bad-alg");', ""],
  ["plaid", "kid not required", 'if (typeof kid !== "string" || !kid) throw new WebhookError("no-kid");', ""],
  ["plaid", "retired keys accepted", 'if (fetched.expiredAt !== null) throw new WebhookError("key-expired");', ""],
  ["plaid", "signature not checked", "({ payload } = await jwtVerify(header, key, { algorithms: [\"ES256\"], clockTolerance: 5 }));", "payload = (await import(\"jose\")).decodeJwt(header);"],
  ["plaid", "old webhooks accepted", "now() - payload.iat > WEBHOOK_MAX_AGE_SEC", "false"],
  ["plaid", "future webhooks accepted", "|| payload.iat - now() > 5", ""],
  ["plaid", "five minutes became an hour", "export const WEBHOOK_MAX_AGE_SEC = 300;", "export const WEBHOOK_MAX_AGE_SEC = 3600;"],
  ["plaid", "body hash not compared", "if (!timingSafeEqual(actual, Buffer.from(claimed, \"hex\"))) throw new WebhookError(\"body-mismatch\");", ""],
  ["plaid", "missing hash accepted", "if (typeof claimed !== \"string\" || !/^[0-9a-f]{64}$/.test(claimed)) throw new WebhookError(\"no-hash\");", ""],
  ["plaid", "any cached key is used for an unknown key id", "let jwk = keys.get(kid);", "let jwk = keys.get(kid) ?? keys.values().next().value;"],
  ["plaid", "keys never cached", "      keys.set(kid, jwk);", ""],
  ["route", "webhook acted on before it is verified", "        await opts.verify(raw, request.headers[\"plaid-verification\"] as string | undefined);", "        void opts.verify(raw, request.headers[\"plaid-verification\"] as string | undefined).catch(() => {});"],
  ["route", "any webhook triggers a sync", 'if (event.webhook_type === "TRANSACTIONS" && event.webhook_code === "SYNC_UPDATES_AVAILABLE" && typeof event.item_id === "string") {', 'if (typeof event.item_id === "string") {'],
  ["route", "unknown item not refused", 'if (!accessToken) return reply.code(404).send({ error: "unknown-item" });', ""],
];

// A guard that bounds a loop can, when broken, make the suite run forever; a timeout is a red run, and the process tree is ended.
const run = () => {
  const r = spawnSync("npx", ["tsx", "tests/test-banking.ts"], { cwd: root, shell: true, encoding: "utf8", timeout: 90000, killSignal: "SIGKILL" });
  if (r.error && r.error.code === "ETIMEDOUT") {
    spawnSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'test-banking' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"]);
    return { status: 1, stdout: "timed out" };
  }
  return r;
};
const restore = () => { for (const [k, p] of Object.entries(files)) writeFileSync(p, originals[k]); };

const base = run();
if (base.status !== 0) {
  console.error("baseline is red");
  console.error(base.stdout.slice(-1500));
  process.exit(2);
}
let caught = 0;
const survivors = [];
try {
  for (const [file, name, find, replace, extra = []] of mutants) {
    let src = originals[file].replace(/\r\n/g, "\n");
    const pairs = [[find, replace], ...extra];
    if (pairs.some(([f]) => src.split(f).length !== 2)) {
      survivors.push(`${name} (anchor not found exactly once)`);
      console.log(`STALE    ${name}`);
      continue;
    }
    for (const [f, r] of pairs) src = src.replace(f, () => r);
    writeFileSync(files[file], src);
    const r = run();
    restore();
    if (r.status !== 0) {
      caught++;
      console.log(`caught   ${name}`);
    } else {
      survivors.push(name);
      console.log(`SURVIVED ${name}`);
    }
  }
} finally {
  restore();
}
for (const [k, p] of Object.entries(files)) {
  if (readFileSync(p, "utf8") !== originals[k]) {
    console.error(`${k} not restored`);
    process.exit(2);
  }
}
console.log(`\n${caught} of ${mutants.length} mutants caught, ${survivors.length} survived`);
if (survivors.length) {
  console.log(survivors.join("\n"));
  process.exit(1);
}
