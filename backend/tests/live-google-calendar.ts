// The calendar sync against the real Google Calendar API. It makes one secondary calendar, lets the running API's
// own scheduler write a run into it, syncs through the app's code, and deletes that calendar at the end. No other
// calendar or event is read or changed.
//
// Needs the API running with GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and CALENDAR_TOKEN_KEY, a local Supabase,
// GOOGLE_TOKEN_FILE (JSON with client_id, client_secret, refresh_token; read only) and APP_USER_EMAIL, an existing
// user of that stack with the Pro plan.
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const token = JSON.parse(readFileSync(process.env.GOOGLE_TOKEN_FILE!, "utf8"));
const { GoogleCalendar, API_BASE } = await import("../src/calendar/google.js");
const { encrypt } = await import("../src/calendar/secret.js");
const { syncUser } = await import("../src/calendar/service.js");
const { eventIdForRun } = await import("../src/calendar/sync.js");

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
}

const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!) as any;
const found = (await db.auth.admin.listUsers({ perPage: 1000 })).data.users.find((u: any) => u.email === process.env.APP_USER_EMAIL);
if (!found) throw new Error("APP_USER_EMAIL is not a user of this stack");
const userId: string = found.id;

const google = new GoogleCalendar({ clientId: token.client_id, clientSecret: token.client_secret }, token.refresh_token);
const calendar = await google.createCalendar(`AutoFlow Pro sync test ${new Date().toISOString()}`);
const calendarPath = `/calendars/${encodeURIComponent(calendar.id)}`;

const access = (await (await fetch("https://oauth2.googleapis.com/token", {
  method: "POST",
  body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token.refresh_token, client_id: token.client_id, client_secret: token.client_secret }),
})).json() as any).access_token;
const api = (method: string, path: string, body?: unknown) =>
  fetch(`${API_BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${access}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
const live = async () => ((await (await api("GET", `${calendarPath}/events?maxResults=250`)).json() as any).items ?? []) as any[];
const mirror = async () =>
  ((await db.from("calendar_events").select("google_event_id, summary").eq("user_id", userId)).data ?? []) as any[];

try {
  check("a secondary calendar was created", Boolean(calendar.id) && calendar.id.endsWith("@group.calendar.google.com"));
  await db.from("calendar_connections").upsert({
    user_id: userId,
    calendar_id: calendar.id,
    refresh_token_encrypted: encrypt(token.refresh_token, process.env.CALENDAR_TOKEN_KEY!),
    sync_token: null,
  });

  const workflow = (await db.from("workflows").insert({
    user_id: userId,
    name: "Morning price check",
    definition: { steps: [{ id: "s1", type: "wait", config: { waitType: "time", duration: 100 } }] },
  }).select().single()).data;
  const job = (await db.from("scheduled_jobs").insert({
    user_id: userId, workflow_id: workflow.id, cron_schedule: "0 6 * * *", next_run_at: new Date().toISOString(),
  }).select().single()).data;

  // the API's scheduler looks for due jobs once a minute
  let written: any = null;
  for (let i = 0; i < 90 && !written; i += 1) {
    written = (await db.from("calendar_run_events").select("*, executions!inner(scheduled_job_id)").eq("executions.scheduled_job_id", job.id).maybeSingle()).data;
    if (!written) await new Promise((r) => setTimeout(r, 1000));
  }
  check("the running API's scheduler wrote the run to the calendar", Boolean(written));
  const runEventId = eventIdForRun(written.execution_id);
  await db.from("scheduled_jobs").delete().eq("id", job.id);

  let result = await syncUser(userId);
  check("first sync is a full one", result?.mode === "full", JSON.stringify(result));
  check("the run event is in the mirror", (await mirror()).some((e) => e.google_event_id === runEventId && e.summary === "Scheduled run: Morning price check"));

  // forget that it was written: the same run is sent again with the same id
  await db.from("calendar_run_events").delete().eq("execution_id", written.execution_id);
  await db.from("executions").update({ scheduled_job_id: (await db.from("scheduled_jobs").insert({ user_id: userId, workflow_id: workflow.id, cron_schedule: "0 6 * * *", next_run_at: new Date(Date.now() + 86_400_000).toISOString(), is_active: false }).select().single()).data.id }).eq("id", written.execution_id);
  result = await syncUser(userId);
  check("sending the run again creates no second event", result?.written === 0 && (await live()).length === 1, `${(await live()).length} event(s)`);
  check("that sync used the sync token", result?.mode === "incremental", JSON.stringify(result));

  const added = await (await api("POST", `${calendarPath}/events`, {
    summary: "Added in Google Calendar",
    start: { dateTime: new Date(Date.now() + 3600_000).toISOString() },
    end: { dateTime: new Date(Date.now() + 5400_000).toISOString() },
  })).json() as any;
  result = await syncUser(userId);
  check("an event added in Google arrives incrementally", result?.mode === "incremental" && (await mirror()).some((e) => e.google_event_id === added.id), JSON.stringify(result));
  await api("DELETE", `${calendarPath}/events/${added.id}`);
  result = await syncUser(userId);
  check("deleting it in Google removes it here", result?.removed === 1 && !(await mirror()).some((e) => e.google_event_id === added.id), JSON.stringify(result));

  // a token Google cannot use any more, to see what the real API answers
  const current = (await db.from("calendar_connections").select("sync_token").eq("user_id", userId).single()).data.sync_token;
  const stale = `${current.slice(0, -6)}AAAAAA`;
  const probe = await api("GET", `${calendarPath}/events?syncToken=${encodeURIComponent(stale)}`);
  console.log(`  note  real API answer to an altered sync token: HTTP ${probe.status}`);
  if (probe.status === 410) {
    await db.from("calendar_connections").update({ sync_token: stale }).eq("user_id", userId);
    result = await syncUser(userId);
    check("a real 410 ends in a full resync", result?.resynced === true && result.mode === "full", JSON.stringify(result));
  }
  await syncUser(userId);
  check("the mirror equals the calendar", (await mirror()).length === (await live()).length && (await live()).length === 1);
} finally {
  const gone = await api("DELETE", calendarPath);
  check("the test calendar was deleted", gone.status === 204, `HTTP ${gone.status}`);
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
