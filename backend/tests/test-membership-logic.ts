// Membership logic with no database and no account: webhook signatures and event mapping, backoff, the OAuth state
// and token sealing, and the calendar sync run over many random worlds against tests/google-standin.ts.
import Stripe from "stripe";
import { buildChange, handleEvent, verifyEvent, type BillingStore, type Change, type StripeReads } from "../src/billing/webhook.js";
import { parseChoice } from "../src/billing/plans.js";
import { fetchWithBackoff, GoogleApiError, GoogleCalendar } from "../src/calendar/google.js";
import { eventIdForRun, syncCalendar, type CalendarStore, type MirroredEvent, type ScheduledRun } from "../src/calendar/sync.js";
import { decrypt, encrypt, readState, signState } from "../src/calendar/secret.js";
import { GoogleStandin, type Fault } from "./google-standin.js";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${!ok && detail ? `: ${detail}` : ""}`);
}
const throws = (fn: () => unknown) => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};

console.log("Webhook signature");
{
  const secret = "whsec_test_only";
  const payload = '{"id":"evt_1",  "type":"invoice.paid","data":{"object":{}}}';
  const header = Stripe.webhooks.generateTestHeaderString({ payload, secret });
  check("a signed body is accepted", verifyEvent(Buffer.from(payload), header, secret).id === "evt_1");
  check("one changed byte is refused", throws(() => verifyEvent(Buffer.from(payload.replace("evt_1", "evt_2")), header, secret)));
  check("the same JSON written differently is refused", throws(() => verifyEvent(Buffer.from(JSON.stringify(JSON.parse(payload))), header, secret)));
  check("another secret is refused", throws(() => verifyEvent(Buffer.from(payload), header, "whsec_other")));
  check("a missing header is refused", throws(() => verifyEvent(Buffer.from(payload), undefined, secret)));
  const old = Stripe.webhooks.generateTestHeaderString({ payload, secret, timestamp: Math.floor(Date.now() / 1000) - 600 });
  check("a ten minute old signature is refused", throws(() => verifyEvent(Buffer.from(payload), old, secret)));
}

console.log("Event mapping");
{
  const sub = {
    id: "sub_1", customer: "cus_1", status: "active", currency: "gbp", metadata: {}, latest_invoice: "in_1",
    cancel_at: null, cancel_at_period_end: true,
    items: { data: [{ current_period_end: 1_800_000_000, price: { id: "price_1", recurring: { interval: "month" } } }] },
  };
  const reads: StripeReads = {
    subscriptions: { retrieve: async () => sub },
    invoicePayments: { list: async () => ({ data: [{ invoice: { id: "in_1", parent: { subscription_details: { subscription: "sub_1" } } } }] }) },
    identity: { verificationSessions: { retrieve: async () => ({ id: "vs_1", status: "verified", metadata: { user_id: "u1" } }) } },
  };
  const applied: string[] = [];
  const store: BillingStore = {
    userForCustomer: async (c) => (c === "cus_1" ? "u1" : null),
    applyEvent: async (id) => (applied.includes(id) ? "duplicate" : (applied.push(id), "applied")),
  };
  const event = (type: string, object: any) => ({ id: `evt_${type}`, type, data: { object } });
  const map = (type: string, object: any) => buildChange(event(type, object), reads, store);
  const invoice = { id: "in_1", parent: { subscription_details: { subscription: "sub_1" } } };

  const checkout = await map("checkout.session.completed", { mode: "subscription", subscription: "sub_1" });
  check("checkout completed reads the subscription", checkout?.subscription?.user_id === "u1" && checkout.subscription.interval === "month");
  check("a scheduled cancellation keeps its end date", checkout?.subscription?.cancel_at === new Date(1_800_000_000_000).toISOString());
  check("a payment mode checkout is ignored", (await map("checkout.session.completed", { mode: "payment" })) === null);
  check("invoice paid records the invoice", (await map("invoice.paid", invoice))?.paid_invoice_id === "in_1");
  check("payment failed records the invoice", (await map("invoice.payment_failed", invoice))?.failed_invoice_id === "in_1");
  check("subscription updated is mapped", (await map("customer.subscription.updated", { id: "sub_1" }))?.subscription?.id === "sub_1");
  check("subscription deleted is mapped", (await map("customer.subscription.deleted", { id: "sub_1" }))?.subscription?.id === "sub_1");
  check("a full refund names the invoice", (await map("charge.refunded", { refunded: true, payment_intent: "pi_1" }))?.refunded_invoice_id === "in_1");
  check("a partial refund changes nothing", (await map("charge.refunded", { refunded: false, payment_intent: "pi_1" })) === null);
  for (const name of ["verified", "requires_input", "canceled"]) {
    const change = await map(`identity.verification_session.${name}`, { id: "vs_1" });
    check(`identity ${name} reads the session back`, change?.identity?.session_id === "vs_1" && change.identity.user_id === "u1");
  }
  check("an unrelated event is ignored", (await handleEvent(event("customer.created", {}), reads, store)) === "ignored");
  check("the first delivery applies", (await handleEvent(event("invoice.paid", invoice), reads, store)) === "applied");
  check("the second delivery is a duplicate", (await handleEvent(event("invoice.paid", invoice), reads, store)) === "duplicate");
}

console.log("Plan choice");
check("GBP monthly is a choice", parseChoice({ interval: "month", currency: "gbp" }) !== null);
check("another currency is refused", parseChoice({ interval: "month", currency: "php" }) === null);
check("another interval is refused", parseChoice({ interval: "week", currency: "usd" }) === null);
check("no body is refused", parseChoice(undefined) === null);

console.log("Backoff");
{
  const waits: number[] = [];
  const opts = { sleep: async (ms: number) => void waits.push(ms), random: () => 1 };
  const answers = (...list: (Response | Error)[]) => {
    let calls = 0;
    const request = async () => {
      const next = list[Math.min(calls++, list.length - 1)];
      if (next instanceof Error) throw next;
      return next.clone();
    };
    return { request, calls: () => calls };
  };
  const json = (status: number, reason = "x", headers = {}) =>
    new Response(JSON.stringify({ error: { errors: [{ reason }] } }), { status, headers });
  const outcome = async (a: ReturnType<typeof answers>) =>
    fetchWithBackoff(a.request, opts).then((r) => r.status, (e) => (e instanceof GoogleApiError ? e.status : "network"));

  let a = answers(json(429), json(500), json(503), json(200));
  check("429, 500 and 503 are retried until success", (await outcome(a)) === 200 && a.calls() === 4);
  check("the waits double", waits.join() === "500,1000,2000", waits.join());
  a = answers(json(403, "rateLimitExceeded"), json(200));
  check("a 403 rate limit is retried", (await outcome(a)) === 200);
  for (const status of [400, 401, 403, 404, 409, 410]) {
    a = answers(json(status, "forbidden"));
    check(`${status} is not retried`, (await outcome(a)) === status && a.calls() === 1);
  }
  a = answers(json(500));
  check("it gives up after five tries", (await outcome(a)) === 500 && a.calls() === 5);
  a = answers(new Error("reset"), json(200));
  check("a dropped connection is retried", (await outcome(a)) === 200 && a.calls() === 2);
  waits.length = 0;
  await outcome(answers(json(429, "x", { "retry-after": "7" }), json(200)));
  check("Retry-After is honoured", waits[0] === 7000, waits.join());
}

console.log("State and sealing");
{
  const state = signState("user-1", "k", 1000);
  check("a signed state gives back the user", readState(state, "k", 2000) === "user-1");
  check("an expired state is refused", readState(state, "k", 1000 + 11 * 60_000) === null);
  check("another key is refused", readState(state, "other", 2000) === null);
  const forged = `${Buffer.from("user-2|99999999999999").toString("base64url")}.${state.split(".")[1]}`;
  check("a swapped user is refused", readState(forged, "k", 2000) === null);
  const sealed = encrypt("refresh-token", "k");
  check("a sealed token opens with the key", decrypt(sealed, "k") === "refresh-token" && !sealed.includes("refresh-token"));
  check("another key cannot open it", throws(() => decrypt(sealed, "other")));
}

// ---------------------------------------------------------------------------------------------------------------
// Calendar sync over random worlds. Events are added, edited and deleted in Google, runs are scheduled, tokens
// expire and requests fail, some after Google has already written. Rules:
//   1. after a sync that succeeded, the mirror equals what is live in Google
//   2. one run never has two events
//   3. once the faults stop, every scheduled run has been written
// ---------------------------------------------------------------------------------------------------------------
console.log("Calendar sync, random worlds");
{
  const standin = await new GoogleStandin().start();
  const config = { clientId: "c", clientSecret: "s", apiBase: standin.url, tokenUrl: `${standin.url}/token` };
  const WORLDS = 120;
  const broken: string[] = [];
  const seen = { full: 0, incremental: 0, resynced: 0, failed: 0, paged: 0, lostWrites: 0 };

  for (let seed = 1; seed <= WORLDS && broken.length < 5; seed += 1) {
    let x = seed * 2654435761;
    const rand = (n: number) => {
      x = (x * 1103515245 + 12345) % 2147483648;
      return Math.floor(x / 65536) % n;
    };
    const calendarId = `w${seed}@standin`;
    const runs: ScheduledRun[] = [];
    const written = new Set<string>();
    const mirror = new Map<string, MirroredEvent>();
    let syncToken: string | null = null;
    const store: CalendarStore = {
      pendingRuns: async () => runs.filter((r) => !written.has(r.executionId)),
      markRunWritten: async (_u, id) => void written.add(id),
      replaceEvents: async (_u, events) => {
        mirror.clear();
        for (const e of events) mirror.set(e.id, e);
      },
      applyChanges: async (_u, upserts, removed) => {
        for (const e of upserts) mirror.set(e.id, e);
        for (const id of removed) mirror.delete(id);
      },
      saveSyncToken: async (_u, t) => void (syncToken = t),
    };
    const google = new GoogleCalendar(config, "r", { sleep: async () => {} });
    standin.pageSize = 1 + rand(4);

    const compare = (step: number) => {
      const live = standin.live(calendarId).map((e) => `${e.id}=${e.summary}`).sort().join();
      const got = [...mirror.values()].map((e) => `${e.id}=${e.summary}`).sort().join();
      if (live !== got) broken.push(`seed ${seed} step ${step}: mirror differs from Google`);
    };
    const sync = async (step: number) => {
      try {
        const result = await syncCalendar(google, store, "u", { calendarId, syncToken });
        seen[result.mode] += 1;
        if (result.resynced) seen.resynced += 1;
        compare(step);
      } catch {
        seen.failed += 1;
      }
    };

    for (let step = 0; step < 30; step += 1) {
      const action = rand(8);
      const existing = standin.live(calendarId);
      if (action === 0) standin.put(calendarId, `ext${seed}x${step}`, `added ${step}`);
      else if (action === 1 && existing.length) standin.put(calendarId, existing[rand(existing.length)].id, `edited ${step}`);
      else if (action === 2 && existing.length) standin.cancel(calendarId, existing[rand(existing.length)].id);
      else if (action === 3) {
        const executionId = `${String(seed).padStart(8, "0")}-0000-4000-8000-${String(step).padStart(12, "0")}`;
        runs.push({ executionId, workflowName: `wf ${step}`, startedAt: "2027-01-02T10:00:00.000Z" });
      } else if (action === 4) standin.expireSyncTokens();
      else if (action === 5) {
        const kinds: Fault[] = ["429", "500", "503", "403rate", "drop", "dropAfter"];
        // sometimes more failures in a row than the client will retry
        const kind = kinds[rand(kinds.length)];
        if (kind === "dropAfter") seen.lostWrites += 1;
        for (let i = 0, n = 1 + rand(7); i < n; i += 1) standin.faults.push(kind);
      } else await sync(step);
    }
    standin.faults.length = 0;
    await sync(99);
    for (const run of runs) {
      const events = standin.live(calendarId).filter((e) => e.description === `Execution ${run.executionId}`);
      // a run event the user deleted in Google stays deleted, so "at most one live" and "was written"
      if (events.length > 1) broken.push(`seed ${seed}: run written ${events.length} times`);
      if (!standin.calendars.get(calendarId)!.has(eventIdForRun(run.executionId))) broken.push(`seed ${seed}: run never written`);
    }
    if (standin.requests.some((r) => r.includes("pageToken"))) seen.paged += 1;
    standin.requests.length = 0;
  }

  check(`${WORLDS} worlds hold all three rules`, broken.length === 0, broken.join("; "));
  check(
    "the worlds reached full, incremental, 410 resync, paging, failed syncs and lost writes",
    seen.full > 0 && seen.incremental > 0 && seen.resynced > 10 && seen.paged > 10 && seen.failed > 10 && seen.lostWrites > 10,
    JSON.stringify(seen)
  );
  console.log(`  counts: ${JSON.stringify(seen)}`);
  standin.stop();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
