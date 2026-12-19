// LIFESPAN: permanent
// The URL policy on its own, with a fake resolver so no network is used: every notation of an internal address, the
// cloud metadata address, IPv6 forms, names that resolve inside, the allow list, and the cache.
// Run: npm run test:url-policy
import { UrlPolicy, nonPublicRange } from "../src/security/urlPolicy.js";

let passed = 0;
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) passed++;
  else failed++;
  if (!ok) console.log(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`);
};

const DNS: Record<string, string[]> = {
  "example.test": ["93.184.216.34"],
  "corp.internal.test": ["10.0.4.7"],
  "mixed.test": ["93.184.216.34", "192.168.1.20"],
  "rebind.test": ["93.184.216.34"],
  "v6.test": ["2606:4700:4700::1111"],
  "v6-inside.test": ["fd00::5"],
  "gone.test": [],
};
let lookups = 0;
const resolve = async (host: string) => {
  lookups++;
  if (!(host in DNS)) throw new Error("ENOTFOUND");
  return DNS[host];
};
let clock = 1_000;
const policy = (allow: string[] = []) => new UrlPolicy({ allow, resolve, cacheMs: 30_000, now: () => clock });

const refused = async (p: UrlPolicy, url: string) => !(await p.decide(url)).ok;
const allowed = async (p: UrlPolicy, url: string) => (await p.decide(url)).ok;

const p = policy();

// addresses that must never be reachable, in every notation the URL parser accepts
for (const url of [
  "http://127.0.0.1/",
  "http://127.1/",
  "http://2130706433/",
  "http://0x7f000001/",
  "http://0177.0.0.1/",
  "http://localhost/",
  "http://app.localhost:3000/",
  "http://[::1]/",
  "http://[::ffff:127.0.0.1]/",
  "http://[::ffff:7f00:1]/",
  "http://0.0.0.0/",
  "http://10.1.2.3/",
  "http://172.16.0.1/",
  "http://172.31.255.255/",
  "http://192.168.0.1/",
  "http://169.254.169.254/latest/meta-data/",
  "http://[fd00:ec2::254]/",
  "http://[fe80::1]/",
  "http://100.64.0.1/",
  "http://224.0.0.1/",
  "http://255.255.255.255/",
]) {
  check(`refuses ${url}`, await refused(p, url));
}

// schemes
for (const url of ["file:///etc/passwd", "file://example.test/share/x", "ftp://example.test/x", "javascript:alert(1)", "blob:http://example.test/abc", "chrome://settings"]) {
  check(`refuses scheme in ${url}`, await refused(p, url));
}
check("refuses text that is not a URL", await refused(p, "not a url"));
check("allows a data page, which makes no request itself", await allowed(p, "data:text/html,<p>hi</p>"));
check("allows about:blank", await allowed(p, "about:blank"));

// public addresses and names
for (const url of ["https://example.test/path?q=1", "http://93.184.216.34/", "https://[2606:4700:4700::1111]/", "https://v6.test/", "http://example.test:8080/"]) {
  check(`allows ${url}`, await allowed(p, url));
}
check("allows the address just outside 172.16.0.0/12", await allowed(p, "http://172.32.0.1/"));
check("allows the address just outside 100.64.0.0/10", await allowed(p, "http://100.128.0.1/"));

// names are judged by what they resolve to
check("refuses a name that resolves to a private address", await refused(p, "http://corp.internal.test/"));
check("refuses a name with one public and one private record", await refused(p, "http://mixed.test/"));
check("refuses a name that resolves to a unique local IPv6 address", await refused(p, "http://v6-inside.test/"));
check("refuses a name that does not resolve", await refused(p, "http://nope.test/"));
check("refuses a name with no records", await refused(p, "http://gone.test/"));
check("userinfo cannot hide the real host", await refused(p, "http://example.test@127.0.0.1/"));
check("userinfo with a public name still judges the real host", await allowed(p, "http://127.0.0.1@example.test/"));
check("a trailing dot does not change the host", await refused(p, "http://localhost./"));

// the allow list
const a = policy(["127.0.0.1:8080", "corp.internal.test", "[::1]:9000"]);
check("allow list admits the exact host and port", await allowed(a, "http://127.0.0.1:8080/x"));
check("allow list does not admit another port on that host", await refused(a, "http://127.0.0.1:8081/"));
check("allow list does not admit the same port on another host", await refused(a, "http://10.0.0.1:8080/"));
check("a bare host entry admits every port of that host", await allowed(a, "http://corp.internal.test:9999/"));
check("allow list admits an IPv6 host and port", await allowed(a, "http://[::1]:9000/"));
check("allow list does not widen the other metadata address", await refused(a, "http://169.254.169.254/"));

// from the environment
check("an unset variable allows nothing private", await refused(UrlPolicy.fromEnv({}), "http://127.0.0.1:8080/"));
check("the variable is a comma list", await allowed(UrlPolicy.fromEnv({ ALLOW_PRIVATE_NAVIGATION: " a.test:1 , 127.0.0.1:8080 " }), "http://127.0.0.1:8080/"));
check("an empty entry allows nothing", await refused(UrlPolicy.fromEnv({ ALLOW_PRIVATE_NAVIGATION: ",," }), "http://127.0.0.1/"));

// the cache: a page makes many requests to few hosts, and a record that changes is seen after the window
const c = policy();
lookups = 0;
await c.decide("http://example.test/a");
await c.decide("http://example.test/b");
check("one lookup serves repeated requests to a host", lookups === 1, `lookups=${lookups}`);
DNS["rebind.test"] = ["93.184.216.34"];
await c.decide("http://rebind.test/");
DNS["rebind.test"] = ["10.0.0.9"];
check("a changed record is still cached inside the window", await allowed(c, "http://rebind.test/"));
clock += 31_000;
check("a changed record is seen once the window passes", await refused(c, "http://rebind.test/"));

// ranges report which rule fired
check("range label names the metadata range", (nonPublicRange("169.254.169.254") ?? "").includes("metadata"));
check("a public address has no range", nonPublicRange("8.8.8.8") === null);
check("an IPv4 mapped IPv6 address is judged as the IPv4 address", nonPublicRange("::ffff:10.0.0.1") !== null);

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
