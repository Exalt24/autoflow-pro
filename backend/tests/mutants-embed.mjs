// LIFESPAN: permanent
// Mutation check for src/embed: break one guard, run tests/test-embed.ts, require it to go red, restore the file byte for byte.
// Server guards run with EMBED_SKIP_BROWSER=1 (no Chromium); guards in the three browser scripts run the full file.
// Two guards are not mutated because a second guard covers the same case in every reachable state:
//   frame.js `parents.includes(e.origin)` is behind `e.source === window.parent`, and sdk.js `e.origin !== frameOrigin` is behind the source check.
// Run: npm run test:embed-mutants
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = {
  auth: join(root, "src/embed/embedAuth.ts"),
  routes: join(root, "src/embed/embedRoutes.ts"),
  frame: join(root, "src/embed/public/frame.js"),
  sdk: join(root, "src/embed/public/sdk.js"),
  widget: join(root, "src/embed/public/widget.js"),
};
const originals = Object.fromEntries(Object.entries(files).map(([k, p]) => [k, readFileSync(p, "utf8")]));

// [file, browser?, name, find, replace]
const mutants = [
  ["auth", false, "weak partner secrets allowed", "Buffer.byteLength(p.secret) < 32", "Buffer.byteLength(p.secret) < 0"],
  ["auth", false, "origins need not be exact", "if (new URL(o).origin !== o) throw", "if (false) throw"],
  ["auth", false, "token id never burned", 'if (!jtis.claim(payload.jti as string, exp, now)) throw new EmbedAuthError("replayed");', ""],
  ["auth", false, "token lifetime unlimited", "if (exp - iat > MAX_PARTNER_TOKEN_LIFETIME_SEC)", "if (false)"],
  ["auth", false, "tokens from the future accepted", "if (iat > now + 5) throw", "if (false) throw"],
  ["auth", false, "audience not checked", "        audience: PARTNER_AUDIENCE,\n", ""],
  ["auth", false, "issuer not tied to the kid", "        issuer: kid,\n", ""],
  ["auth", false, "any HMAC size accepted", 'algorithms: ["HS256"],\n        issuer: kid,', 'algorithms: ["HS256", "HS512"],\n        issuer: kid,'],
  ["auth", false, "session lives for a day", ".setExpirationTime(expiresAt)", ".setExpirationTime(expiresAt + 86400)"],
  ["auth", false, "removed partner keeps its sessions", "if (!Object.hasOwn(opts.partners, partnerId)) throw new EmbedAuthError(\"session-invalid\");", ""],
  ["auth", false, "empty workflow or subject accepted", 'typeof payload.wf !== "string" || payload.wf === "" || typeof payload.sub !== "string" || payload.sub === ""', 'typeof payload.wf !== "string" || typeof payload.sub !== "string"'],
  ["routes", false, "frame can be framed by anyone", "`frame-ancestors ${partner.origins.join(\" \")}`", '"frame-ancestors *"'],
  ["routes", false, "unknown partner name reaches object properties", "Object.hasOwn(opts.auth.partners, partnerId)", "partnerId in opts.auth.partners"],
  ["routes", false, "session issued to any origin", "if (!originAllowed(req.headers.origin, result.partnerId))", "if (false)"],
  ["routes", false, "any listed origin passes for any partner", "return opts.auth.partners[partnerId]?.origins.includes(origin) ?? false;", "return true;"],
  ["routes", false, "run status ignores the origin", "if (!originAllowed(req.headers.origin, session.partnerId)) return reply.code(403)", "if (false) return reply.code(403)"],
  ["routes", false, "cors answers with a star", 'reply.header("access-control-allow-origin", origin).header("vary", "Origin");', 'reply.header("access-control-allow-origin", "*");'],
  ["routes", false, "preflight open to every origin", "if (!origin || !allOrigins.has(origin)) return reply.code(403).send();", "if (!origin) return reply.code(403).send();"],
  ["routes", false, "any file name served", "if (!ASSETS.has(file)) return reply.code(404).send();", ""],
  ["routes", false, "frame page cached", '.header("cache-control", "no-store")\n      .header("referrer-policy"', '.header("referrer-policy"'],
  ["routes", false, "huge tokens accepted", ".max(4096)", ".max(4096000)"],
  ["frame", true, "frame trusts any window", "if (e.source !== window.parent) return;", ""],
  ["frame", true, "frame stops polling", "timer = setTimeout(poll, 2000);", ""],
  ["frame", true, "frame never reports its height", "post({ type: \"autoflow:resize\"", "void ({ type: \"autoflow:resize\""],
  ["sdk", true, "sdk trusts any frame of the same origin", "if (e.source !== iframe.contentWindow || e.origin !== frameOrigin) return;", "if (e.origin !== frameOrigin) return;"],
  ["sdk", true, "sdk ignores resize", 'else if (d.type === "autoflow:resize"', 'else if (false && d.type === "autoflow:resize"'],
  ["widget", true, "workflow name drawn as HTML", "this.#name.textContent = d.name;", "this.#name.innerHTML = d.name;"],
  ["widget", true, "colour left to inheritance", ".card { font: 14px/1.4 system-ui, sans-serif; color: #111;", ".card { "],
  ["widget", true, "failed run drawn in pale red", '.state[data-status="failed"] { color: #cf222e; }', '.state[data-status="failed"] { color: #ff9a9a; }'],
  ["widget", true, "finished run drawn in pale green", '.state[data-status="succeeded"] { color: #1a7f37; }', '.state[data-status="succeeded"] { color: #86e29b; }'],
  ["sdk", true, "iframe has no title", 'iframe.title = options.title || "Workflow status";', ""],
  ["widget", true, "widget styles added to the page", "this.#root.adoptedStyleSheets = [sheet];", "document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];"],
];

const run = (browser) =>
  spawnSync("npx", ["tsx", "tests/test-embed.ts"], {
    cwd: root,
    shell: true,
    encoding: "utf8",
    env: { ...process.env, ...(browser ? {} : { EMBED_SKIP_BROWSER: "1" }) },
  });
const restore = () => {
  for (const [k, p] of Object.entries(files)) writeFileSync(p, originals[k]);
};

const base = run(true);
if (base.status !== 0) {
  console.error("baseline is red");
  console.error(base.stdout.slice(-1500));
  process.exit(2);
}
let caught = 0;
const survivors = [];
try {
  for (const [file, browser, name, find, replace] of mutants) {
    const src = originals[file].replace(/\r\n/g, "\n");
    if (src.split(find).length !== 2) {
      survivors.push(`${name} (anchor not found exactly once)`);
      console.log(`STALE    ${name}`);
      continue;
    }
    writeFileSync(files[file], src.replace(find, replace));
    const r = run(browser);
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
