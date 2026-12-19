import http from 'node:http';
import { Ledger } from './ledger.ts';
import { JobMessage } from './messages.ts';
import { runAgent } from './agent.ts';

const port = Number(process.env.AGENT_PORT ?? 8700);
const host = process.env.AGENT_HOST ?? '127.0.0.1';
const dir = process.env.LEDGER_DIR ?? './ledger-data';
const cdpUrl = process.env.CDP_URL ?? 'http://127.0.0.1:9222';
const leaseMs = Number(process.env.LEASE_MS ?? 5000);
const token = process.env.AGENT_TOKEN ?? '';

const ledger = await Ledger.open(dir);
const stop = new AbortController();
const log = (l: string) => console.log(`${new Date().toISOString()} ${l}`);

function send(res: http.ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  try {
    if (token && req.headers.authorization !== `Bearer ${token}`) return send(res, 401, { error: 'unauthorized' });
    const url = new URL(req.url ?? '/', 'http://x');
    if (req.method === 'GET' && url.pathname === '/status') return send(res, 200, await ledger.counts());
    if (req.method === 'GET' && url.pathname.startsWith('/jobs/')) {
      const job = await ledger.get(decodeURIComponent(url.pathname.slice(6)));
      return job ? send(res, 200, job) : send(res, 404, { error: 'no such job' });
    }
    if (req.method === 'POST' && url.pathname === '/jobs') {
      let raw = '';
      for await (const c of req) {
        raw += c;
        if (raw.length > 16_384) return send(res, 413, { error: 'too large' });
      }
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        return send(res, 400, { error: 'not json' });
      }
      const parsed = JobMessage.safeParse(json);
      if (!parsed.success) return send(res, 400, { error: 'invalid job', issues: parsed.error.issues.map((i) => i.message) });
      // acknowledged only after the durable write
      const fresh = await ledger.enqueue(parsed.data);
      return send(res, 202, { id: parsed.data.id, accepted: fresh });
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: (e as Error).message });
  }
});

server.listen(port, host, () => log(`agent listening on ${host}:${port}, ledger ${dir}, browser ${cdpUrl}`));
const loop = runAgent({ ledger, cdpUrl, leaseMs, log }, stop.signal);

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, async () => {
    log(`${sig}: stopping`);
    stop.abort();
    server.close();
    await Promise.race([loop, new Promise((r) => setTimeout(r, 2000))]);
    await ledger.close().catch(() => {});
    process.exit(0);
  });
}
