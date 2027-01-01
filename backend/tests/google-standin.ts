// A stand-in for the parts of Google Calendar v3 the app calls, written from Google's documentation:
// token refresh and code exchange, calendars.insert, events.insert (409 on a taken id) and events.list with
// pageToken, syncToken and 410 "fullSyncRequired". Faults can be queued to exercise the retry path.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export type Fault = "429" | "500" | "503" | "403rate" | "drop" | "dropAfter";

interface Stored {
  id: string;
  summary?: string;
  description?: string;
  start?: any;
  end?: any;
  status: "confirmed" | "cancelled";
  version: number;
}

export class GoogleStandin {
  calendars = new Map<string, Map<string, Stored>>();
  faults: Fault[] = [];
  requests: string[] = [];
  pageSize = 250;
  private version = 0;
  private generation = 0;
  private pages = new Map<string, { rest: Stored[]; syncToken: string }>();
  private server!: Server;
  url = "";

  async start() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const url = new URL(req.url!, "http://x");
        this.requests.push(`${req.method} ${url.pathname}${url.search}`);
        const fault = url.pathname.startsWith("/calendars") ? this.faults.shift() : undefined;
        const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
          res.writeHead(status, { "content-type": "application/json", ...headers });
          res.end(JSON.stringify(body));
        };
        const error = (status: number, reason: string, headers: Record<string, string> = {}) =>
          send(status, { error: { code: status, message: reason, errors: [{ reason }] } }, headers);

        if (fault === "drop") return req.socket.destroy();
        if (fault === "429") return error(429, "rateLimitExceeded", { "retry-after": "1" });
        if (fault === "500" || fault === "503") return error(Number(fault), "backendError");
        if (fault === "403rate") return error(403, "userRateLimitExceeded");

        const body = Buffer.concat(chunks).toString();
        const answer = this.handle(req.method!, url, body, req.headers.authorization);
        // the write happens and the answer is lost on the way back
        if (fault === "dropAfter") return req.socket.destroy();
        if (answer.status >= 400) return error(answer.status, answer.reason!);
        send(answer.status, answer.body);
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  stop() {
    this.server.closeAllConnections();
    this.server.close();
  }

  put(calendarId: string, id: string, summary: string, extra: Partial<Stored> = {}) {
    this.calendar(calendarId).set(id, {
      id,
      summary,
      start: { dateTime: "2027-01-02T10:00:00Z" },
      end: { dateTime: "2027-01-02T10:05:00Z" },
      ...extra,
      status: "confirmed",
      version: ++this.version,
    });
  }

  cancel(calendarId: string, id: string) {
    const event = this.calendar(calendarId).get(id);
    if (event) Object.assign(event, { status: "cancelled", version: ++this.version });
  }

  /** Every sync token handed out so far stops working, as when Google expires them. */
  expireSyncTokens() {
    this.generation += 1;
  }

  live(calendarId: string): Stored[] {
    return [...this.calendar(calendarId).values()].filter((e) => e.status === "confirmed");
  }

  private calendar(id: string) {
    let calendar = this.calendars.get(id);
    if (!calendar) this.calendars.set(id, (calendar = new Map()));
    return calendar;
  }

  private handle(method: string, url: URL, body: string, auth?: string): { status: number; body?: unknown; reason?: string } {
    if (url.pathname === "/token") {
      const form = new URLSearchParams(body);
      if (form.get("grant_type") === "authorization_code") {
        return form.get("code") === "good-code"
          ? { status: 200, body: { access_token: "a", refresh_token: "standin-refresh", expires_in: 3600 } }
          : { status: 400, reason: "invalid_grant" };
      }
      return { status: 200, body: { access_token: "a", expires_in: 3600 } };
    }
    if (auth !== "Bearer a") return { status: 401, reason: "authError" };
    if (method === "POST" && url.pathname === "/calendars") {
      const id = `cal${this.calendars.size + 1}@standin`;
      this.calendar(id);
      return { status: 200, body: { id } };
    }
    const match = url.pathname.match(/^\/calendars\/([^/]+)\/events$/);
    if (!match) return { status: 404, reason: "notFound" };
    const calendarId = decodeURIComponent(match[1]);

    if (method === "POST") {
      const event = JSON.parse(body);
      if (!/^[a-v0-9]{5,1024}$/.test(event.id)) return { status: 400, reason: "invalid" };
      if (this.calendar(calendarId).has(event.id)) return { status: 409, reason: "duplicate" };
      this.put(calendarId, event.id, event.summary, event);
      return { status: 200, body: event };
    }

    const pageToken = url.searchParams.get("pageToken");
    let page = pageToken ? this.pages.get(pageToken) : undefined;
    if (!page) {
      const syncToken = url.searchParams.get("syncToken");
      let since = -1;
      if (syncToken) {
        const [generation, version] = syncToken.split(":").map(Number);
        if (generation !== this.generation) return { status: 410, reason: "fullSyncRequired" };
        since = version;
      }
      const all = [...this.calendar(calendarId).values()];
      const rest = all.filter((e) => (syncToken ? e.version > since : e.status === "confirmed"));
      page = { rest: rest.map((e) => ({ ...e })), syncToken: `${this.generation}:${this.version}` };
    }
    const items = page.rest.slice(0, this.pageSize);
    const rest = page.rest.slice(this.pageSize);
    if (rest.length) {
      const next = `p${this.pages.size}-${this.requests.length}`;
      this.pages.set(next, { rest, syncToken: page.syncToken });
      return { status: 200, body: { items, nextPageToken: next } };
    }
    return { status: 200, body: { items, nextSyncToken: page.syncToken } };
  }
}
