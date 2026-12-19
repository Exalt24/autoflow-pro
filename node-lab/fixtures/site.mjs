// A tiny local site the node lab visits. No third party is involved.
import http from 'node:http';

const port = Number(process.env.SITE_PORT ?? 8080);
const page = (title) => `<!doctype html><html><head><title>${title}</title></head><body>${title}</body></html>`;

http
  .createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const send = (body, headers = {}) => {
      res.writeHead(200, { 'content-type': 'text/html', ...headers });
      res.end(body);
    };
    if (url.pathname === '/set') {
      // a persistent cookie, so it is written to the profile directory
      return send(page('cookie set'), { 'set-cookie': 'fleet=profile-ok; Max-Age=3600; Path=/' });
    }
    if (url.pathname === '/whoami') return send(page(`cookie:${req.headers.cookie ?? 'none'}`));
    if (url.pathname === '/slow') {
      const ms = Math.min(Number(url.searchParams.get('ms') ?? 1000), 30_000);
      return void setTimeout(() => send(page(`slow ${ms}`)), ms);
    }
    send(page('Fixture site'));
  })
  .listen(port, '127.0.0.1', () => console.log(`fixture site on 127.0.0.1:${port}`));
