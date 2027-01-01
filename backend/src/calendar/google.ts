/** A small Google Calendar v3 client over fetch: token refresh, retry with backoff, and the calls the sync needs. */

export interface GoogleConfig {
  clientId: string;
  clientSecret: string;
  apiBase?: string;
  tokenUrl?: string;
}

export interface RetryOptions {
  tries?: number;
  baseMs?: number;
  maxMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export class GoogleApiError extends Error {
  constructor(
    public status: number,
    public reason: string,
    message: string
  ) {
    super(message);
    this.name = "GoogleApiError";
  }
}

export const API_BASE = "https://www.googleapis.com/calendar/v3";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
// Google also reports rate limits as 403 with one of these reasons
const RETRY_403 = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);

async function reasonOf(res: Response): Promise<{ reason: string; message: string }> {
  try {
    const body: any = await res.clone().json();
    return {
      reason: body.error?.errors?.[0]?.reason ?? body.error?.status ?? String(body.error ?? ""),
      message: body.error?.message ?? body.error_description ?? res.statusText,
    };
  } catch {
    return { reason: "", message: res.statusText };
  }
}

/** Exponential backoff with jitter. Retries rate limits, server errors and dropped connections, nothing else. */
export async function fetchWithBackoff(
  request: () => Promise<Response>,
  options: RetryOptions = {}
): Promise<Response> {
  const {
    tries = 5,
    baseMs = 500,
    maxMs = 16_000,
    sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    random = Math.random,
  } = options;

  for (let attempt = 1; ; attempt += 1) {
    const backoff = Math.min(maxMs, baseMs * 2 ** (attempt - 1)) * (0.5 + random() / 2);
    let res: Response;
    try {
      res = await request();
    } catch (error) {
      if (attempt >= tries) throw error;
      await sleep(backoff);
      continue;
    }
    if (res.ok) return res;

    const { reason, message } = await reasonOf(res);
    const retryable = RETRY_STATUS.has(res.status) || (res.status === 403 && RETRY_403.has(reason));
    if (!retryable || attempt >= tries) throw new GoogleApiError(res.status, reason, message);

    const retryAfter = Number(res.headers.get("retry-after"));
    await sleep(retryAfter > 0 ? Math.min(maxMs, retryAfter * 1000) : backoff);
  }
}

export interface GoogleEvent {
  id: string;
  status?: string;
  summary?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
}

export interface EventPage {
  items?: GoogleEvent[];
  nextPageToken?: string;
  nextSyncToken?: string;
}

export class GoogleCalendar {
  private access: { token: string; expires: number } | null = null;
  private base: string;

  constructor(
    private config: GoogleConfig,
    private refreshToken: string,
    private retry: RetryOptions = {}
  ) {
    this.base = config.apiBase ?? API_BASE;
  }

  private async accessToken(): Promise<string> {
    if (this.access && this.access.expires > Date.now() + 60_000) return this.access.token;
    const res = await fetchWithBackoff(
      () =>
        fetch(this.config.tokenUrl ?? TOKEN_URL, {
          method: "POST",
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: this.refreshToken,
            client_id: this.config.clientId,
            client_secret: this.config.clientSecret,
          }),
        }),
      this.retry
    );
    const body: any = await res.json();
    this.access = { token: body.access_token, expires: Date.now() + (body.expires_in ?? 3600) * 1000 };
    return this.access.token;
  }

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    const token = await this.accessToken();
    const res = await fetchWithBackoff(
      () =>
        fetch(`${this.base}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        }),
      this.retry
    );
    return res.status === 204 ? null : res.json();
  }

  createCalendar(summary: string): Promise<{ id: string }> {
    return this.call("POST", "/calendars", { summary });
  }

  listEvents(calendarId: string, params: { syncToken?: string; pageToken?: string }): Promise<EventPage> {
    const query = new URLSearchParams({ maxResults: "250" });
    if (params.syncToken) query.set("syncToken", params.syncToken);
    if (params.pageToken) query.set("pageToken", params.pageToken);
    return this.call("GET", `/calendars/${encodeURIComponent(calendarId)}/events?${query}`);
  }

  /** The caller picks the id, so sending the same event twice is answered 409 instead of making a second one. */
  async insertEventOnce(
    calendarId: string,
    event: { id: string; summary: string; description?: string; start: string; end: string }
  ): Promise<"created" | "exists"> {
    try {
      await this.call("POST", `/calendars/${encodeURIComponent(calendarId)}/events`, {
        id: event.id,
        summary: event.summary,
        description: event.description,
        start: { dateTime: event.start },
        end: { dateTime: event.end },
      });
      return "created";
    } catch (error) {
      if (error instanceof GoogleApiError && error.status === 409) return "exists";
      throw error;
    }
  }
}
