import { supabase } from "../config/supabase.js";
import { hasPro } from "../billing/store.js";
import { GoogleCalendar, type GoogleConfig } from "./google.js";
import { decrypt } from "./secret.js";
import { syncCalendar, writeRuns, type CalendarStore, type SyncResult } from "./sync.js";

// the generated Database type does not list the membership tables
const db = supabase as any;

function must<T extends { error: { message: string } | null }>(result: T): T {
  if (result.error) throw new Error(result.error.message);
  return result;
}

export function calendarConfig(): { google: GoogleConfig; key: string } | null {
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, CALENDAR_TOKEN_KEY, GOOGLE_API_BASE, GOOGLE_TOKEN_URL } = process.env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !CALENDAR_TOKEN_KEY) return null;
  return {
    google: {
      clientId: GOOGLE_CLIENT_ID,
      clientSecret: GOOGLE_CLIENT_SECRET,
      apiBase: GOOGLE_API_BASE || undefined,
      tokenUrl: GOOGLE_TOKEN_URL || undefined,
    },
    key: CALENDAR_TOKEN_KEY,
  };
}

const row = (userId: string, e: { id: string; summary: string | null; startsAt: string | null; endsAt: string | null }) => ({
  user_id: userId,
  google_event_id: e.id,
  summary: e.summary,
  starts_at: e.startsAt,
  ends_at: e.endsAt,
  updated_at: new Date().toISOString(),
});

export const calendarStore: CalendarStore = {
  async pendingRuns(userId) {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { data } = must(
      await db
        .from("executions")
        .select("id, started_at, workflows(name), calendar_run_events(execution_id)")
        .eq("user_id", userId)
        .not("scheduled_job_id", "is", null)
        .gte("started_at", since)
        .order("started_at")
        .limit(500)
    ) as any;
    return (data ?? [])
      .filter((e: any) => !e.calendar_run_events || e.calendar_run_events.length === 0)
      .map((e: any) => ({
        executionId: e.id,
        workflowName: e.workflows?.name ?? "workflow",
        startedAt: e.started_at,
      }));
  },
  async markRunWritten(userId, executionId, eventId) {
    must(
      await db
        .from("calendar_run_events")
        .upsert({ execution_id: executionId, user_id: userId, google_event_id: eventId })
    );
  },
  async replaceEvents(userId, events) {
    must(await db.from("calendar_events").delete().eq("user_id", userId));
    if (events.length) must(await db.from("calendar_events").upsert(events.map((e) => row(userId, e))));
  },
  async applyChanges(userId, upserts, removedIds) {
    if (upserts.length) must(await db.from("calendar_events").upsert(upserts.map((e) => row(userId, e))));
    if (removedIds.length) {
      must(await db.from("calendar_events").delete().eq("user_id", userId).in("google_event_id", removedIds));
    }
  },
  async saveSyncToken(userId, syncToken) {
    must(
      await db
        .from("calendar_connections")
        .update({ sync_token: syncToken, last_synced_at: new Date().toISOString() })
        .eq("user_id", userId)
    );
  },
};

async function connectionFor(userId: string) {
  const config = calendarConfig();
  if (!config) return null;
  const { data } = must(
    await db.from("calendar_connections").select("*").eq("user_id", userId).maybeSingle()
  ) as any;
  if (!data) return null;
  return {
    google: new GoogleCalendar(config.google, decrypt(data.refresh_token_encrypted, config.key)),
    calendarId: data.calendar_id as string,
    syncToken: data.sync_token as string | null,
  };
}

// one sync per user at a time, so two clicks cannot interleave their writes
const running = new Map<string, Promise<SyncResult | null>>();

export function syncUser(userId: string): Promise<SyncResult | null> {
  let job = running.get(userId);
  if (!job) {
    job = (async () => {
      const connection = await connectionFor(userId);
      return connection ? syncCalendar(connection.google, calendarStore, userId, connection) : null;
    })().finally(() => running.delete(userId));
    running.set(userId, job);
  }
  return job;
}

/** Called by the scheduler after it starts a run. A run that cannot be written now is picked up by the next sync. */
export async function writeScheduledRun(userId: string): Promise<void> {
  if (!calendarConfig() || !(await hasPro(userId))) return;
  const connection = await connectionFor(userId);
  if (connection) await writeRuns(connection.google, calendarStore, userId, connection.calendarId);
}
