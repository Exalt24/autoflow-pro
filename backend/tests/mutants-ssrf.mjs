// LIFESPAN: permanent
// Mutation check for the URL policy and the navigation guard: break one rule, run the test that owns it, require it to
// go red, restore both files byte for byte. Policy rules run tests/test-url-policy.ts (no browser); the guard and the
// engine wiring run tests/test-ssrf.ts in Chromium.
// Not mutated because the fake resolver makes them equivalent: the explicit `localhost` refusal and the trailing dot
// strip (a real resolver turns both into 127.0.0.1, which the range table refuses anyway), and the 100.64.0.0/10 width
// (the tests only probe its two ends).
// Run: npm run test:ssrf-mutants
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = {
  policy: join(root, "src/security/urlPolicy.ts"),
  engine: join(root, "src/services/AutomationEngine.ts"),
};
const originals = Object.fromEntries(Object.entries(files).map(([k, p]) => [k, readFileSync(p, "utf8")]));

// [file, test, name, find, replace]
const mutants = [
  ["policy", "unit", "metadata range shrunk to one address", '"169.254.0.0", 16, "ipv4"', '"169.254.0.0", 32, "ipv4"'],
  ["policy", "unit", "10.0.0.0/8 not refused", '  ["private 10.0.0.0/8", "10.0.0.0", 8, "ipv4"],\n', ""],
  ["policy", "unit", "172.16.0.0/12 cut to /16", '"172.16.0.0", 12', '"172.16.0.0", 16'],
  ["policy", "unit", "192.168.0.0/16 cut to /24", '"192.168.0.0", 16', '"192.168.0.0", 24'],
  ["policy", "unit", "unique local IPv6 range cut", '"fc00::", 7', '"fc00::", 16'],
  ["policy", "unit", "file scheme allowed", 'url.protocol !== "http:" && url.protocol !== "https:"', 'url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "file:"'],
  ["policy", "unit", "data pages refused", 'if (url.protocol === "data:" || raw === "about:blank") return { ok: true };', 'if (raw === "about:blank") return { ok: true };'],
  ["policy", "unit", "only the first record is judged", "for (const address of addresses) {", "for (const address of addresses.slice(0, 1)) {"],
  ["policy", "unit", "cache never expires", "if (hit && hit.until > this.now()) {", "if (hit) {"],
  ["policy", "unit", "a name with no records passes", "if (addresses.length === 0) return", "if (false) return"],
  ["policy", "unit", "a name that does not resolve passes", "addresses = await this.resolve(host);\n        } catch {\n          return { ok: false, reason: `${host} does not resolve` };", "addresses = await this.resolve(host);\n        } catch {\n          return { ok: true };"],
  ["policy", "unit", "allow list ignores the port", "if (this.allow.has(host) || this.allow.has(hostPort)) return { ok: true };", 'if ([...this.allow].some((a) => a.split(":")[0] === host) || this.allow.has(hostPort)) return { ok: true };'],
  ["policy", "unit", "bare host entries ignored", "if (this.allow.has(host) || this.allow.has(hostPort)) return { ok: true };", "if (this.allow.has(hostPort)) return { ok: true };"],
  ["policy", "ssrf", "requests are not checked", "if (!verdict.ok) {\n      onBlocked?.(url, verdict.reason);", "if (false) {\n      onBlocked?.(url, verdict.reason);"],
  ["policy", "ssrf", "redirect target not judged", "if (!next.ok) {", "if (false) {"],
  ["policy", "ssrf", "browser follows redirects itself", "route.fetch({ maxRedirects: 0 })", "route.fetch()"],
  ["policy", "ssrf", "every request refused", "await route.fulfill({ response });", 'await route.abort("failed");'],
  ["policy", "ssrf", "WebSockets not checked", 'const verdict = await policy.decide(ws.url().replace(/^ws/, "http"));', "const verdict: Verdict = { ok: true };"],
  ["engine", "ssrf", "guard never installed", "await installNavigationGuard(resources.context, this.urlPolicy, (url, reason) => {", "void ((resources.context, this.urlPolicy), (url: string, reason: string) => {"],
  ["engine", "ssrf", "navigate step skips the policy", "if (!verdict.ok) return { success: false, error: `Navigation blocked: ${verdict.reason}` };", ""],
  ["engine", "ssrf", "download step skips the policy", "if (!verdict.ok) return { success: false, error: `Download blocked: ${verdict.reason}` };", ""],
  ["engine", "ssrf", "default policy allows loopback", "config?.urlPolicy ?? UrlPolicy.fromEnv()", 'config?.urlPolicy ?? new UrlPolicy({ allow: ["127.0.0.1"] })'],
  ["engine", "ssrf", "download promise left unhandled", "downloadPromise.catch(() => {});", ""],
];

const tests = { unit: ["tests/test-url-policy.ts"], ssrf: ["tests/test-ssrf.ts"] };
const run = (which) => spawnSync("npx", ["tsx", ...tests[which]], { cwd: root, shell: true, encoding: "utf8" });
const restore = () => {
  for (const [k, p] of Object.entries(files)) writeFileSync(p, originals[k]);
};

for (const which of ["unit", "ssrf"]) {
  const base = run(which);
  if (base.status !== 0) {
    console.error(`baseline is red for ${which}`);
    console.error((base.stdout + base.stderr).slice(-1500));
    process.exit(2);
  }
}
let caught = 0;
const survivors = [];
try {
  for (const [file, which, name, find, replace] of mutants) {
    const src = originals[file].replace(/\r\n/g, "\n");
    if (src.split(find).length !== 2) {
      survivors.push(`${name} (anchor not found exactly once)`);
      console.log(`STALE    ${name}`);
      continue;
    }
    writeFileSync(files[file], src.replace(find, replace));
    const r = run(which);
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
