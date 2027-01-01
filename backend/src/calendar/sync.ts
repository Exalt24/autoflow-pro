import { GoogleApiError, type GoogleCalendar, type GoogleEvent } from "./google.js";

export interface ScheduledRun {
  executionId: string;
  workflowName: string;
  startedAt: string;
}

export interface MirroredEvent {
  id: string;
  summary: string | null;
  startsAt: string | null;
  endsAt: string | null;
}

export interface CalendarStore {
  /** Scheduled runs of this user that have no calendar event recorded yet. */
  pendingRuns(userId: string): Promise<ScheduledRun[]>;
  markRunWritten(userId: string, executionId: string, eventId: string): Promise<void>;
  /** Replace the whole mirror (after a full sync). */
  replaceEvents(userId: string, events: MirroredEvent[]): Promise<void>;
  applyChanges(userId: string, upserts: MirroredEvent[], removedIds: string[]): Promise<void>;
  saveSyncToken(userId: string, syncToken: string): Promise<void>;
}

export interface SyncResult {
  mode: "full" | "incremental";
  resynced: boolean;
  written: number;
  changed: number;
  removed: number;
}

/** Google event ids allow 0-9 and a-v, so a UUID without its dashes is a legal, stable id for one run. */
export const eventIdForRun = (executionId: string): string => `af${executionId.replace(/-/g, "").toLowerCase()}`;

const mirrored = (e: GoogleEvent): MirroredEvent => ({
  id: e.id,
  summary: e.summary ?? null,
  startsAt: e.start?.dateTime ?? e.start?.date ?? null,
  endsAt: e.end?.dateTime ?? e.end?.date ?? null,
});

export async function writeRuns(
  google: GoogleCalendar,
  store: CalendarStore,
  userId: string,
  calendarId: string
): Promise<number> {
  let written = 0;
  for (const run of await store.pendingRuns(userId)) {
    const id = eventIdForRun(run.executionId);
    const start = new Date(run.startedAt);
    const outcome = await google.insertEventOnce(calendarId, {
      id,
      summary: `Scheduled run: ${run.workflowName}`,
      description: `Execution ${run.executionId}`,
      start: start.toISOString(),
      end: new Date(start.getTime() + 5 * 60_000).toISOString(),
    });
    if (outcome === "created") written += 1;
    await store.markRunWritten(userId, run.executionId, id);
  }
  return written;
}

async function pull(google: GoogleCalendar, calendarId: string, syncToken: string | null) {
  const items: GoogleEvent[] = [];
  let pageToken: string | undefined;
  let nextSyncToken: string | undefined;
  do {
    const page = await google.listEvents(calendarId, { syncToken: syncToken ?? undefined, pageToken });
    items.push(...(page.items ?? []));
    pageToken = page.nextPageToken;
    nextSyncToken = page.nextSyncToken;
  } while (pageToken);
  if (!nextSyncToken) throw new Error("Google sent no sync token on the last page");
  return { items, nextSyncToken };
}

export async function syncCalendar(
  google: GoogleCalendar,
  store: CalendarStore,
  userId: string,
  connection: { calendarId: string; syncToken: string | null }
): Promise<SyncResult> {
  const written = await writeRuns(google, store, userId, connection.calendarId);

  let token = connection.syncToken;
  let resynced = false;
  let pulled;
  try {
    pulled = await pull(google, connection.calendarId, token);
  } catch (error) {
    // 410: Google has dropped the sync token, so the only way back is a full read
    if (!(error instanceof GoogleApiError && error.status === 410 && token)) throw error;
    token = null;
    resynced = true;
    pulled = await pull(google, connection.calendarId, null);
  }

  const live = pulled.items.filter((e) => e.status !== "cancelled").map(mirrored);
  const removed = pulled.items.filter((e) => e.status === "cancelled").map((e) => e.id);
  if (token) await store.applyChanges(userId, live, removed);
  else await store.replaceEvents(userId, live);
  // saved last: if anything above fails, the next sync asks for the same changes again
  await store.saveSyncToken(userId, pulled.nextSyncToken);

  return {
    mode: token ? "incremental" : "full",
    resynced,
    written,
    changed: live.length,
    removed: removed.length,
  };
}
