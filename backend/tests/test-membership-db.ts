// The membership layer against a local Supabase stack: row level security and the badge trigger (each rule is
// tried as a signed-in user), company claim and affiliation, events applied once, the plan gate and the calendar
// routes through the real Fastify plugin, with tests/google-standin.ts for Google. No Stripe account is used:
// Stripe reads are stand-ins and webhook bodies are signed locally.
//
// Needs `npx supabase start`, migrations 001 to 003, and SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_KEY.
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import Fastify from "fastify";
import Stripe from "stripe";
import { GoogleStandin } from "./google-standin.js";

const URL_ = process.env.SUPABASE_URL!;
const ANON = process.env.SUPABASE_ANON_KEY!;
const SERVICE = process.env.SUPABASE_SERVICE_KEY!;
if (!/127\.0\.0\.1|localhost/.test(URL_ ?? "")) throw new Error("this test only runs against a local Supabase stack");

const standin = await new GoogleStandin().start();
Object.assign(process.env, {
  REDIS_URL: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
  STRIPE_SECRET_KEY: "sk_test_not_a_real_key",
  STRIPE_WEBHOOK_SECRET: "whsec_local_test",
  GOOGLE_CLIENT_ID: "client",
  GOOGLE_CLIENT_SECRET: "secret",
  CALENDAR_TOKEN_KEY: "local-test-key",
  GOOGLE_API_BASE: standin.url,
  GOOGLE_TOKEN_URL: `${standin.url}/token`,
});
const { membershipRoutes } = await import("../src/api/membership.js");
const { billingStore, hasPro } = await import("../src/billing/store.js");
const { handleEvent } = await import("../src/billing/webhook.js");

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${!ok && detail ? `: ${detail}` : ""}`);
}

const admin = createClient(URL_, SERVICE, { auth: { persistSession: false } }) as any;
const run = randomUUID().slice(0, 8);
const users: string[] = [];

interface Person {
  id: string;
  email: string;
  token: string;
  db: SupabaseClient<any, any, any>;
}
async function person(email: string, confirmed = true): Promise<Person> {
  const password = `Pw-${randomUUID()}`;
  const made = await admin.auth.admin.createUser({ email, password, email_confirm: confirmed });
  if (made.error) throw made.error;
  users.push(made.data.user.id);
  const db = createClient(URL_, ANON, { auth: { persistSession: false } });
  const signed = await db.auth.signInWithPassword({ email, password });
  return { id: made.data.user.id, email, token: signed.data.session?.access_token ?? "", db };
}
const count = async (table: string, column: string, value: string) =>
  (await admin.from(table).select("*", { count: "exact", head: true }).eq(column, value)).count;

const domain = `acme-${run}.example`;
const alice = await person(`alice@${domain}`);
const bob = await person(`bob@${domain}`);
const carol = await person(`carol@other-${run}.example`);
const pub = await person(`pub-${run}@gmail.com`);

const app = Fastify();
await app.register(membershipRoutes, { prefix: "/api" });
const call = (who: Person, method: "GET" | "POST" | "DELETE", url: string, payload?: object) =>
  app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${who.token}` }, payload });

console.log("Applying events once, and the plan they give");
const periodEnd = Math.floor(Date.now() / 1000) + 30 * 86400;
const sub: any = {
  id: `sub_${run}`, customer: `cus_${run}`, status: "active", currency: "gbp", metadata: { user_id: alice.id },
  latest_invoice: "in_1", cancel_at: null, cancel_at_period_end: false,
  items: { data: [{ current_period_end: periodEnd, price: { id: "price_1", recurring: { interval: "month" } } }] },
};
let invoiceRefunded = "in_1";
let session: any = { id: `vs_${run}`, status: "requires_input", metadata: { user_id: alice.id }, last_error: { code: "document_expired" } };
const reads = {
  subscriptions: { retrieve: async () => structuredClone(sub) },
  invoicePayments: {
    list: async () => ({ data: [{ invoice: { id: invoiceRefunded, parent: { subscription_details: { subscription: sub.id } } } }] }),
  },
  identity: { verificationSessions: { retrieve: async () => structuredClone(session) } },
};
const send = (id: string, type: string, object: any = {}) =>
  handleEvent({ id: `${id}_${run}`, type, data: { object } }, reads, billingStore);
const invoice = (id: string) => ({ id, parent: { subscription_details: { subscription: sub.id } } });
const row = async () => (await admin.from("subscriptions").select("*").eq("stripe_subscription_id", sub.id).single()).data;

check("no plan before any event", !(await hasPro(alice.id)));
const checkout = () => send("evt_co", "checkout.session.completed", { mode: "subscription", subscription: sub.id });
check("checkout completed applies", (await checkout()) === "applied");
check("the plan is Pro", await hasPro(alice.id));
sub.status = "past_due";
check("the same event again is a duplicate", (await checkout()) === "duplicate");
check("a duplicate changes nothing", (await row()).status === "active");
const raced = await Promise.all([1, 2, 3, 4, 5].map(() => send("evt_race", "customer.subscription.updated", { id: sub.id })));
check("five deliveries at once apply exactly once", raced.filter((r) => r === "applied").length === 1, raced.join());
check("past due takes the plan away", !(await hasPro(alice.id)));
await send("evt_fail", "invoice.payment_failed", invoice("in_2"));
check("a failed payment is recorded", Boolean((await row()).payment_failed_at));
sub.status = "active";
sub.latest_invoice = "in_2";
await send("evt_paid", "invoice.paid", invoice("in_2"));
check("a paid renewal clears the failure", (await row()).payment_failed_at === null && (await row()).last_paid_invoice_id === "in_2");
invoiceRefunded = "in_2";
await send("evt_ref", "charge.refunded", { refunded: true, payment_intent: "pi_1" });
check("a full refund of the current invoice takes the plan away", !(await hasPro(alice.id)));
sub.latest_invoice = "in_3";
await send("evt_paid3", "invoice.paid", invoice("in_3"));
check("the next paid invoice brings it back", await hasPro(alice.id));
await billingStore.applyEvent(`evt_old_${run}`, "customer.subscription.updated", {
  subscription: {
    id: sub.id, user_id: alice.id, customer_id: sub.customer, status: "canceled", price_id: null, interval: null,
    currency: null, current_period_end: null, cancel_at: null, latest_invoice_id: null, synced_at: "2020-01-01T00:00:00Z",
  },
});
check("an older read never overwrites a newer one", (await row()).status === "active");

console.log("A user cannot give themselves a plan, an event or a badge");
const tries: [string, () => PromiseLike<{ error: any }>][] = [
  ["insert a subscription", () => alice.db.from("subscriptions").insert({ stripe_subscription_id: `x_${run}`, user_id: alice.id, stripe_customer_id: "c", status: "active", synced_at: new Date().toISOString() })],
  ["update their subscription", () => alice.db.from("subscriptions").update({ status: "active" }).eq("user_id", alice.id)],
  ["call apply_stripe_event", () => alice.db.rpc("apply_stripe_event", { p_event_id: "x", p_type: "x", p_change: {} })],
  ["read the event ledger", () => alice.db.from("stripe_events").select("*")],
  ["insert a profile that is already verified", () => carol.db.from("profiles").insert({ user_id: carol.id, identity_verified: true })],
  ["write a verification record", () => alice.db.from("identity_verifications").insert({ user_id: alice.id, session_id: "v", status: "verified" })],
  ["read calendar tokens", () => alice.db.from("calendar_connections").select("*")],
];
for (const [name, attempt] of tries) {
  const { error } = await attempt();
  check(`refused: ${name}`, Boolean(error), "no error");
}
check("a user can make their own profile", !(await carol.db.from("profiles").insert({ user_id: carol.id, display_name: "Carol" })).error);
for (const [name, patch] of [["set the badge", { identity_verified: true }], ["date the badge", { identity_verified_at: new Date().toISOString() }]] as const) {
  const { error } = await carol.db.from("profiles").update(patch).eq("user_id", carol.id);
  check(`refused: ${name} by update`, /identity check only/.test(error?.message ?? ""), error?.message ?? "no error");
}
const { error: upsertError } = await carol.db.from("profiles").upsert({ user_id: carol.id, identity_verified: true });
check("refused: set the badge by upsert", Boolean(upsertError));
check("the badge is still off", (await admin.from("profiles").select("identity_verified").eq("user_id", carol.id).single()).data.identity_verified === false);
check("another user's profile is invisible", (await alice.db.from("profiles").select("*").eq("user_id", carol.id)).data?.length === 0);
check("another user's subscription is invisible", (await bob.db.from("subscriptions").select("*")).data?.length === 0);

console.log("Identity events");
const badge = async () => (await admin.from("profiles").select("identity_verified").eq("user_id", alice.id).maybeSingle()).data?.identity_verified === true;
await admin.from("identity_verifications").insert({ user_id: alice.id, session_id: session.id, status: "requires_input" });
await send("evt_id1", "identity.verification_session.requires_input", { id: session.id });
const record = async () => (await admin.from("identity_verifications").select("*").eq("user_id", alice.id).single()).data;
check("requires_input keeps the reason and gives no badge", (await record()).last_error_code === "document_expired" && !(await badge()));
session = { id: `vs_older_${run}`, status: "verified", metadata: { user_id: alice.id } };
await send("evt_id2", "identity.verification_session.verified", { id: session.id });
check("a session that is not the latest gives no badge", !(await badge()));
session = { id: `vs_${run}`, status: "canceled", metadata: { user_id: alice.id } };
await send("evt_id3", "identity.verification_session.canceled", { id: session.id });
check("canceled gives no badge", (await record()).status === "canceled" && !(await badge()));
session.status = "verified";
await send("evt_id4", "identity.verification_session.verified", { id: session.id });
check("verified gives the badge", await badge());
session.status = "requires_input";
await send("evt_id5", "identity.verification_session.requires_input", { id: session.id });
check("a late requires_input does not take it back", (await record()).status === "verified" && (await badge()));

console.log("Company claim and staff");
const rpc = (who: Person, fn: string, args?: object) => who.db.rpc(fn, args as any);
let r = await rpc(pub, "claim_company", { p_name: "Public Co" });
check("a public mail domain cannot claim", /public mail domain/.test(r.error?.message ?? ""), r.error?.message);
const unconfirmed = await person(`new@${domain}`, false);
if (unconfirmed.token) {
  r = await rpc(unconfirmed, "claim_company", { p_name: "Early Co" });
  check("an unconfirmed address cannot claim", /confirm your email/.test(r.error?.message ?? ""), r.error?.message);
} else check("an unconfirmed address cannot even sign in", true);
r = await rpc(bob, "join_company");
check("nobody can join before a claim", Boolean(r.error));
r = await rpc(alice, "claim_company", { p_name: "Acme" });
check("a company email claims its domain", !r.error, r.error?.message);
const companyId = r.data as string;
r = await rpc(bob, "claim_company", { p_name: "Acme again" });
check("the domain cannot be claimed twice", /already claimed/.test(r.error?.message ?? ""), r.error?.message);
r = await rpc(bob, "join_company");
check("staff are queued for approval", r.data === "pending", r.error?.message);
check("a pending person is not an admin", (await bob.db.from("affiliation_audit").select("*")).data?.length === 0);
const rows = async (who: Person) => ((await who.db.from("company_affiliations").select("*")).data ?? []) as any[];
check("a pending person sees only their own row", (await rows(bob)).map((x) => x.user_id).join() === bob.id);
const bobRow = (await rows(bob))[0].id;
const aliceRow = (await rows(alice)).find((x) => x.user_id === alice.id).id;
r = await rpc(bob, "decide_affiliation", { p_affiliation: bobRow, p_decision: "approve" });
check("refused: approve yourself", /only an admin/.test(r.error?.message ?? ""), r.error?.message);
r = await rpc(carol, "decide_affiliation", { p_affiliation: bobRow, p_decision: "approve" });
check("refused: an outsider approves", /only an admin/.test(r.error?.message ?? ""), r.error?.message);
await bob.db.from("company_affiliations").update({ status: "approved", role: "admin" }).eq("id", bobRow);
check("refused: write the row directly", (await rows(bob))[0].status === "pending" && (await rows(bob))[0].role === "staff");
check("refused: insert an affiliation", Boolean((await carol.db.from("company_affiliations").insert({ company_id: companyId, user_id: carol.id, email: carol.email, status: "approved" })).error));
check("an outsider sees no company, staff or history",
  (await carol.db.from("companies").select("*")).data?.length === 0 &&
  (await rows(carol)).length === 0 &&
  (await carol.db.from("affiliation_audit").select("*")).data?.length === 0);
r = await rpc(alice, "decide_affiliation", { p_affiliation: bobRow, p_decision: "approve" });
check("the admin approves", r.data === "approved", r.error?.message);
r = await rpc(alice, "decide_affiliation", { p_affiliation: aliceRow, p_decision: "revoke" });
check("the admin cannot revoke themselves", Boolean(r.error));
r = await rpc(alice, "decide_affiliation", { p_affiliation: bobRow, p_decision: "revoke" });
check("the admin revokes", r.data === "revoked", r.error?.message);
r = await rpc(bob, "join_company");
check("a revoked person cannot re-join alone", r.data === "revoked", String(r.data));
const audit = ((await alice.db.from("affiliation_audit").select("action").order("id")).data ?? []).map((x: any) => x.action);
check("each change left one audit row", audit.join() === "claimed,requested,approved,revoked", audit.join());
check("refused: erase the history", Boolean((await alice.db.from("affiliation_audit").delete().eq("company_id", companyId)).error));
// the data export Edge Function relies on row level security, which lets an admin read colleagues' rows
const exported: any = await (await fetch(`${URL_}/functions/v1/export-my-data`, { headers: { apikey: ANON, Authorization: `Bearer ${alice.token}` } })).json();
check("an admin's data export holds their own affiliation and no colleague's",
  exported.data?.company_affiliations?.map((x: any) => x.user_id).join() === alice.id && !JSON.stringify(exported).includes(bob.email),
  JSON.stringify(exported.data?.company_affiliations ?? exported));
check("the export includes the plan", exported.data?.subscriptions?.length === 1);

const autoDomain = `auto-${run}.example`;
const dana = await person(`dana@${autoDomain}`);
const eli = await person(`eli@${autoDomain}`);
await rpc(dana, "claim_company", { p_name: "Auto Co", p_join_policy: "auto" });
r = await rpc(eli, "join_company");
check("with automatic joining a company email is associated at once", r.data === "approved", r.error?.message);

console.log("Plan gate and calendar routes");
check("the API needs a sign-in", (await app.inject({ method: "GET", url: "/api/membership" })).statusCode === 401);
check("free: connect answers 402", (await call(carol, "POST", "/calendar/connect")).statusCode === 402);
check("free: sync answers 402", (await call(carol, "POST", "/calendar/sync")).statusCode === 402);
const consent = await call(alice, "POST", "/calendar/connect");
const state = new URL(consent.json().url).searchParams.get("state")!;
check("Pro: connect gives a Google consent link asking only for the app's own calendars",
  new URL(consent.json().url).searchParams.get("scope") === "https://www.googleapis.com/auth/calendar.app.created");
check("a callback with a forged state is refused", (await app.inject({ url: `/api/calendar/callback?code=good-code&state=${state}x` })).statusCode === 400);
check("the callback stores the connection", (await app.inject({ url: `/api/calendar/callback?code=good-code&state=${state}` })).statusCode === 302);
const stored = (await admin.from("calendar_connections").select("*").eq("user_id", alice.id).single()).data;
check("the refresh token is stored sealed", !stored.refresh_token_encrypted.includes("standin-refresh"));

const workflow = (await admin.from("workflows").insert({ user_id: alice.id, name: "Nightly prices" }).select().single()).data;
const job = (await admin.from("scheduled_jobs").insert({ user_id: alice.id, workflow_id: workflow.id, cron_schedule: "0 * * * *", next_run_at: new Date(Date.now() + 3600_000).toISOString() }).select().single()).data;
await admin.from("executions").insert([
  { user_id: alice.id, workflow_id: workflow.id, scheduled_job_id: job.id },
  { user_id: alice.id, workflow_id: workflow.id }, // started by hand: not written
]);
let synced = (await call(alice, "POST", "/calendar/sync")).json();
check("the first sync is full and writes the scheduled run only", synced.mode === "full" && synced.written === 1, JSON.stringify(synced));
synced = (await call(alice, "POST", "/calendar/sync")).json();
check("the next sync is incremental and writes nothing twice", synced.mode === "incremental" && synced.written === 0 && standin.live(stored.calendar_id).length === 1, JSON.stringify(synced));
standin.put(stored.calendar_id, "meeting1", "Added in Google");
await call(alice, "POST", "/calendar/sync");
check("an event added in Google arrives", (await count("calendar_events", "user_id", alice.id)) === 2);
standin.cancel(stored.calendar_id, "meeting1");
await call(alice, "POST", "/calendar/sync");
check("an event deleted in Google goes", (await count("calendar_events", "user_id", alice.id)) === 1);
standin.expireSyncTokens();
standin.faults.push("429", "500");
synced = (await call(alice, "POST", "/calendar/sync")).json();
check("410 after two failed tries ends in a full resync", synced.resynced === true && synced.mode === "full", JSON.stringify(synced));
check("a user reads only their own mirrored events", (await bob.db.from("calendar_events").select("*")).data?.length === 0);
const view = (await call(alice, "GET", "/membership")).json();
check("the membership view shows plan, badge and calendar", view.plan === "pro" && view.identity.verified === true && view.calendar.connected === true);
await call(alice, "DELETE", "/calendar");
check("disconnect removes the token and the mirror", (await count("calendar_connections", "user_id", alice.id)) === 0 && (await count("calendar_events", "user_id", alice.id)) === 0);

console.log("Webhook route");
const payload = JSON.stringify({ id: `evt_route_${run}`, type: "customer.created", data: { object: {} } }, null, 2);
const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: "whsec_local_test" });
const post = (body: string, header: string) =>
  app.inject({ method: "POST", url: "/api/webhooks/stripe", headers: { "content-type": "application/json", "stripe-signature": header }, payload: body });
check("a signed body is accepted as sent", (await post(payload, signature)).statusCode === 200);
check("a changed body is refused", (await post(payload.replace("customer.created", "invoice.paid"), signature)).statusCode === 400);
check("an unsigned body is refused", (await post(payload, "t=1,v1=00")).statusCode === 400);

console.log("Erasing an account");
await admin.auth.admin.deleteUser(alice.id);
for (const table of ["subscriptions", "billing_customers", "profiles", "identity_verifications", "company_affiliations", "calendar_run_events"]) {
  check(`no ${table} row is left`, (await count(table, "user_id", alice.id)) === 0);
}
check("the audit history no longer names them", (await count("affiliation_audit", "actor_user_id", alice.id)) === 0);

for (const id of users) await admin.auth.admin.deleteUser(id);
await admin.from("companies").delete().in("domain", [domain, autoDomain]);
await admin.from("stripe_events").delete().like("event_id", `%_${run}`);
await app.close();
standin.stop();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
