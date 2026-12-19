// LIFESPAN: permanent
// Mutation check for the Svix signature verifier and its fuzz harness: break one rule in src/auth/svix.ts, run
// tests/fuzz-svix.ts, require it to go red, restore the file byte for byte.
// Run: npm run test:fuzz-svix-mutants
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const target = join(root, "src/auth/svix.ts");
const original = readFileSync(target, "utf8");

// [name, find, replace]
const mutants = [
  ["non canonical base64 accepted again", 'if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) continue;', ""],
  ["padding made optional", "{43}=$/.test(encoded)", "{43}=?$/.test(encoded)"],
  ["url safe letters allowed", "/^[A-Za-z0-9+/]{43}=$/.test(encoded)", "/^[A-Za-z0-9+/_-]{43}=$/.test(encoded)"],
  ["timestamp checked in one direction only", "Math.abs(now - timestamp) > tolerance", "now - timestamp > tolerance"],
  ["timestamp at the limit refused", "Math.abs(now - timestamp) > tolerance", "Math.abs(now - timestamp) >= tolerance"],
  ["timestamp pattern not anchored", "/^\\d{1,12}$/.test(ts)", "/\\d{1,12}/.test(ts)"],
  ["timestamp may carry a plus sign", "/^\\d{1,12}$/.test(ts)", "/^\\+?\\d{1,12}$/.test(ts)"],
  ["other signature versions trusted", 'if (candidate.slice(0, comma) !== "v1") continue;', ""],
  ["id left out of the signed text", "Buffer.from(`${id}.${ts}.`, \"utf8\")", "Buffer.from(`${ts}.`, \"utf8\")"],
  ["a repeated header takes its first value", "v.length === 1 ? v[0] : undefined", "v[0]"],
  ["empty id passes the header check", "if (!id || !ts || !sig)", "if (id === undefined || !ts || !sig)"],
];

const run = () => spawnSync("npx", ["tsx", "tests/fuzz-svix.ts"], { cwd: root, shell: true, encoding: "utf8", env: { ...process.env, FUZZ_RUNS: "8000" } });

const base = run();
if (base.status !== 0) {
  console.error("baseline is red");
  console.error((base.stdout + base.stderr).slice(-1500));
  process.exit(2);
}
let caught = 0;
const survivors = [];
try {
  for (const [name, find, replace] of mutants) {
    const src = original.replace(/\r\n/g, "\n");
    if (src.split(find).length !== 2) {
      survivors.push(`${name} (anchor not found exactly once)`);
      console.log(`STALE    ${name}`);
      continue;
    }
    writeFileSync(target, src.replace(find, replace));
    const r = run();
    writeFileSync(target, original);
    if (r.status !== 0) {
      caught++;
      console.log(`caught   ${name}`);
    } else {
      survivors.push(name);
      console.log(`SURVIVED ${name}`);
    }
  }
} finally {
  writeFileSync(target, original);
}
if (readFileSync(target, "utf8") !== original) {
  console.error("svix.ts not restored");
  process.exit(2);
}
console.log(`\n${caught} of ${mutants.length} mutants caught, ${survivors.length} survived`);
if (survivors.length) {
  console.log(survivors.join("\n"));
  process.exit(1);
}
