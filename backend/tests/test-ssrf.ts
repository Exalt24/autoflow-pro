// LIFESPAN: permanent
// Proof of concept and regression test for server side request forgery through the automation engine.
// A workflow author chooses every URL a navigate, download or execute_js step visits, and the worker's browser runs
// inside our network. This test runs the real AutomationEngine in real Chromium against two loopback servers:
//   "internal"  stands for a service only the worker can reach (a metadata endpoint, an admin page, Redis over HTTP);
//   "front"     stands for a public site the workflow is meant to use, so it is on the allow list.
// Before the fix every case below read the internal secret; after it none does, and the positive control still works.
// Needs the full Chromium: npx playwright-core install chromium
// Run: npm run test:ssrf
import http from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AutomationEngine } from "../src/services/AutomationEngine.js";
import type { ExecutionContext } from "../src/types/automation.js";
import type { WorkflowStep } from "../src/types/database.js";

let passed = 0;
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${!ok && detail ? `\n      ${detail}` : ""}`);
};

const SECRET = "INTERNAL-SECRET-8f3a91";
let internalHits = 0;
const listen = (srv: http.Server) =>
  new Promise<number>((r) => srv.listen(0, "127.0.0.1", () => r((srv.address() as { port: number }).port)));

const internal = http.createServer((req, res) => {
  internalHits++;
  res.writeHead(200, { "content-type": "text/html", "access-control-allow-origin": "*" });
  res.end(`<html><body><p id="s">${SECRET}</p></body></html>`);
});
// A WebSocket handshake does not always reach the 'request' event, so a socket test counts TCP connections instead.
let tcpConnections = 0;
internal.on("connection", () => {
  tcpConnections++;
});
const internalPort = await listen(internal);
const INTERNAL_URL = `http://127.0.0.1:${internalPort}/`;

const front = http.createServer((req, res) => {
  if (req.url === "/bounce") {
    res.writeHead(302, { location: INTERNAL_URL });
    res.end();
    return;
  }
  if (req.url === "/hop") {
    res.writeHead(302, { location: "/" });
    res.end();
    return;
  }
  if (req.url === "/image-bounce") {
    res.writeHead(302, { location: INTERNAL_URL });
    res.end();
    return;
  }
  if (req.url === "/with-image") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<html><body><p id="s">page with an image</p><img src="/image-bounce"></body></html>`);
    return;
  }
  if (req.url === "/socket") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      `<html><body><p id="out">pending</p><script>
        const ws = new WebSocket(${JSON.stringify(INTERNAL_URL.replace("http", "ws"))});
        ws.onclose = () => { document.getElementById("out").textContent = "socket closed"; };
      </script></body></html>`,
    );
    return;
  }
  if (req.url === "/reaches-inside") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      `<html><body><p id="out">pending</p><script>
        fetch(${JSON.stringify(INTERNAL_URL)}).then((r) => r.text()).then((t) => { document.getElementById("out").textContent = t; })
          .catch(() => { document.getElementById("out").textContent = "request failed"; });
      </script></body></html>`,
    );
    return;
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<html><body><p id="s">public page</p></body></html>`);
});
const frontPort = await listen(front);
const FRONT = `http://127.0.0.1:${frontPort}`;

// The front site is the one private address this deployment chose to allow. The internal port is not on the list.
process.env.ALLOW_PRIVATE_NAVIGATION = `127.0.0.1:${frontPort}`;

const scratch = mkdtempSync(path.join(tmpdir(), "ssrf-"));
const secretFile = path.join(scratch, "secret.html");
writeFileSync(secretFile, `<html><body><p id="s">${SECRET}</p></body></html>`);

const engine = new AutomationEngine({ headless: true, timeout: 6000, screenshotOnError: false });

type Outcome = { threw: string | null; extracted: Record<string, unknown> };
const run = async (steps: Array<Pick<WorkflowStep, "id" | "type" | "config">>): Promise<Outcome> => {
  const ctx: ExecutionContext = {
    executionId: `exec-${Math.random().toString(36).slice(2)}`,
    workflowId: "wf",
    userId: "user",
    definition: { steps: steps as WorkflowStep[] },
    variables: {},
    extractedData: {},
  };
  try {
    await engine.executeWorkflow(ctx);
    return { threw: null, extracted: ctx.extractedData };
  } catch (e) {
    return { threw: String((e as Error).message), extracted: ctx.extractedData };
  }
};
const leaked = (o: Outcome) => JSON.stringify(o.extracted).includes(SECRET);
const readSecret = { id: "read", type: "extract", config: { selector: "#s" } } as const;

try {
  // 1. positive control: an allowed page still works, so the cases below fail for the right reason.
  let before = internalHits;
  let o = await run([{ id: "go", type: "navigate", config: { url: `${FRONT}/` } }, readSecret]);
  check("allowed page loads and extracts", o.threw === null && o.extracted.read === "public page", o.threw ?? JSON.stringify(o.extracted));
  check("allowed page touched nothing internal", internalHits === before);

  // 1b. a redirect between allowed addresses is still followed, so the guard does not break ordinary redirects
  o = await run([{ id: "go", type: "navigate", config: { url: `${FRONT}/hop` } }, readSecret]);
  check("a redirect between allowed addresses is followed", o.threw === null && o.extracted.read === "public page", o.threw ?? JSON.stringify(o.extracted));

  // 1c. an image whose URL redirects to an internal address: the page cannot read it, but the request must not be sent
  before = internalHits;
  o = await run([
    { id: "go", type: "navigate", config: { url: `${FRONT}/with-image` } },
    { id: "settle", type: "wait", config: { duration: 1000 } },
    readSecret,
  ]);
  check("the page with the bouncing image still loads", o.threw === null && o.extracted.read === "page with an image", o.threw ?? JSON.stringify(o.extracted));
  check("the image redirect to an internal address was not followed", internalHits === before, `${internalHits - before} hits`);

  // 2. a navigate step straight to an internal address
  before = internalHits;
  o = await run([{ id: "go", type: "navigate", config: { url: INTERNAL_URL } }, readSecret]);
  check("navigate to an internal address is refused by the step", (o.threw ?? "").includes("Navigation blocked") && !leaked(o), `threw=${o.threw} extracted=${JSON.stringify(o.extracted)}`);
  check("the internal server saw no request from a direct navigate", internalHits === before, `${internalHits - before} hits`);

  // 3. an allowed site redirects to an internal address
  before = internalHits;
  o = await run([{ id: "go", type: "navigate", config: { url: `${FRONT}/bounce` } }, readSecret]);
  check("a redirect from an allowed site to an internal one is refused", o.threw !== null && !leaked(o), `threw=${o.threw} extracted=${JSON.stringify(o.extracted)}`);
  check("the internal server saw no request from the redirect", internalHits === before, `${internalHits - before} hits`);

  // 4. an allowed page whose own script fetches an internal address
  before = internalHits;
  o = await run([
    { id: "go", type: "navigate", config: { url: `${FRONT}/reaches-inside` } },
    { id: "settle", type: "wait", config: { duration: 1500 } },
    { id: "read", type: "extract", config: { selector: "#out" } },
  ]);
  check("a sub request from an allowed page to an internal address is refused", !leaked(o), JSON.stringify(o.extracted));
  check("the internal server saw no sub request", internalHits === before, `${internalHits - before} hits`);

  // 5. execute_js on an allowed page fetches an internal address
  before = internalHits;
  o = await run([
    { id: "go", type: "navigate", config: { url: `${FRONT}/` } },
    { id: "js", type: "execute_js", config: { code: `return fetch(${JSON.stringify(INTERNAL_URL)}).then((r) => r.text()).catch(() => "request failed");` } },
  ]);
  check("execute_js cannot fetch an internal address", internalHits === before, `${internalHits - before} hits`);

  // 6. a file on the worker's own disk
  o = await run([{ id: "go", type: "navigate", config: { url: pathToFileURL(secretFile).href } }, readSecret]);
  check("a file: URL is refused", o.threw !== null && !leaked(o), `threw=${o.threw} extracted=${JSON.stringify(o.extracted)}`);

  // 7. the download step takes a URL too
  before = internalHits;
  o = await run([{ id: "dl", type: "download_file", config: { url: INTERNAL_URL, triggerMethod: "navigate", waitForDownload: false } }]);
  check("download_file to an internal address is refused by the step", (o.threw ?? "").includes("Download blocked"), `threw=${o.threw}`);
  check("the internal server saw no request from download_file", internalHits === before, `${internalHits - before} hits`);

  // 7a. a download step that does not wait for the file must not leave a promise that crashes the worker when the browser closes
  o = await run([{ id: "dl", type: "download_file", config: { url: `${FRONT}/`, triggerMethod: "navigate", waitForDownload: false } }]);
  check("download_file that does not wait finishes and the process survives", o.threw === null, `threw=${o.threw}`);

  // 7b. a WebSocket opened by an allowed page to an internal address
  before = tcpConnections;
  o = await run([
    { id: "go", type: "navigate", config: { url: `${FRONT}/socket` } },
    { id: "settle", type: "wait", config: { duration: 1200 } },
    { id: "read", type: "extract", config: { selector: "#out" } },
  ]);
  check("a WebSocket to an internal address never connects", tcpConnections === before, `${tcpConnections - before} connections`);
  check("the page is told the socket failed", o.extracted.read === "socket closed", JSON.stringify(o.extracted));

  // 8. an address spelled in another notation (decimal form of 127.0.0.1) is the same address
  before = internalHits;
  o = await run([{ id: "go", type: "navigate", config: { url: `http://2130706433:${internalPort}/` } }, readSecret]);
  check("an address written as one decimal number is refused", o.threw !== null && !leaked(o), `threw=${o.threw}`);
  check("the internal server saw no request from the decimal form", internalHits === before, `${internalHits - before} hits`);
} finally {
  await engine.shutdown();
  internal.close();
  front.close();
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
