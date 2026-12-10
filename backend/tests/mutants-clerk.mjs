// LIFESPAN: permanent
// Mutation check for src/auth: break one guard, run tests/test-clerk-auth.ts, require it to go red, restore the file byte for byte.
// A survivor is a guard no test notices. Run: npm run test:clerk-mutants
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = {
  clerk: join(root, "src/auth/clerk.ts"),
  svix: join(root, "src/auth/svix.ts"),
  fastify: join(root, "src/auth/clerkFastify.ts"),
};
const originals = Object.fromEntries(Object.entries(files).map(([k, p]) => [k, readFileSync(p, "utf8")]));

const mutants = [
  ["clerk", "issuer not checked", "        issuer,\n", ""],
  ["clerk", "clock tolerance ten minutes", "opts.clockToleranceSec ?? 5", "opts.clockToleranceSec ?? 600"],
  ["clerk", "nbf not required", 'if (typeof payload.nbf !== "number")', "if (false)"],
  ["clerk", "azp never checked", "!parties.has(azp)", "false"],
  ["clerk", "absent azp refused", "azp !== null && !parties.has(azp)", "(azp === null || !parties.has(azp))"],
  ["clerk", "pending session accepted", 'payload.sts === "pending"', "false"],
  ["clerk", "sid not required", 'typeof payload.sid !== "string" || payload.sid === ""', "false"],
  ["clerk", "key trouble reported as a bad signature", 'return new ClerkAuthError("keys-unavailable");', 'return new ClerkAuthError("bad-signature");'],
  ["clerk", "exp, iat and sub not required", 'requiredClaims: ["exp", "iat", "sub"],', "requiredClaims: [],"],
  ["clerk", "empty origin list allowed", "if (opts.authorizedParties.length === 0) {", "if (false) {"],
  ["clerk", "key set never cached", "opts.jwksCacheMs ?? 10 * 60_000", "0"],
  ["clerk", "bad header falls through to the cookie", "return m ? m[1]! : null;", "if (m) return m[1]!;"],
  ["clerk", "second plan read instead of the first", 'value.split(",")[0]', 'value.split(",")[1]'],
  ["clerk", "refetch cooldown ignored", "opts.jwksCooldownMs ?? 30_000", "0 * (opts.jwksCooldownMs ?? 30_000) + 30_000"],
  ["svix", "future timestamps allowed", "Math.abs(now - timestamp) > tolerance", "now - timestamp > tolerance"],
  ["svix", "tolerance ignored", "Math.abs(now - timestamp) > tolerance", "false"],
  ["svix", "other signature versions trusted", 'if (candidate.slice(0, comma) !== "v1") continue;', ""],
  ["svix", "timestamp not parsed strictly", "/^\\d{1,12}$/", "/^.*$/"],
  ["svix", "secret prefix not checked", 'if (!secret.startsWith("whsec_")) throw new SvixError("bad-secret");', ""],
  ["svix", "repeated header takes the first", "v.length === 1 ? v[0] : undefined", "v[0]"],
  ["svix", "only the first signature is tried", 'for (const candidate of sig.split(" "))', 'for (const candidate of sig.split(" ").slice(0, 1))'],
  ["svix", "id left out of the signed content", "`${id}.${ts}.`", "`${ts}.`"],
  ["svix", "no signature needed when one is listed", "if (!matched) throw", "if (false) throw"],
  ["fastify", "key outage answered 401", 'if (err.code === "keys-unavailable")', "if (false)"],
  ["fastify", "entitlement not checked", "!request.clerk.features.has(feature)", "false"],
  ["fastify", "duplicate deliveries handled again", "if (!(await opts.store.claim(delivery.id)))", "if (false)"],
  ["fastify", "claim kept after a handler failure", "        await opts.store.release(delivery.id);\n", ""],
  ["fastify", "forged delivery acknowledged", 'request.log.warn({ reason: err.code }, "clerk webhook refused");', 'request.log.warn({ reason: err.code }, "clerk webhook refused"); return reply.code(200).send({});'],
  ["fastify", "body not checked against the event schema", "event = eventSchema.parse(", "event = ("],
];

const run = () => spawnSync("npx", ["tsx", "tests/test-clerk-auth.ts"], { cwd: root, shell: true, encoding: "utf8" });
const restore = () => {
  for (const [k, p] of Object.entries(files)) writeFileSync(p, originals[k]);
};

const base = run();
if (base.status !== 0) {
  console.error("baseline is red");
  process.exit(2);
}
let caught = 0;
const survivors = [];
try {
  for (const [file, name, find, replace] of mutants) {
    const src = originals[file].replace(/\r\n/g, "\n");
    if (src.split(find).length !== 2) {
      survivors.push(`${name} (anchor not found exactly once)`);
      console.log(`STALE    ${name}`);
      continue;
    }
    writeFileSync(files[file], src.replace(find, replace));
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
