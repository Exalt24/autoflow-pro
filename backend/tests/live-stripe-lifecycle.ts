// The events Checkout does not produce, made for real in Stripe test mode with a test clock: a renewal, a refund,
// a failed renewal and a deletion, each delivered by `stripe listen` to the running API, then one event replayed.
//
// Needs the API running, `stripe listen --forward-to .../api/webhooks/stripe`, a local Supabase, and
// STRIPE_SECRET_KEY (a test mode key), STRIPE_WEBHOOK_SECRET (the one `listen` prints) and API_URL.
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import Stripe from "stripe";

if (!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_")) throw new Error("this runs in Stripe test mode only");
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!) as any;
const apiUrl = process.env.API_URL ?? "http://localhost:4210/api";
const { ensureCatalog } = await import("../src/billing/catalog.js");

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
}
async function until<T>(read: () => Promise<T>, done: (v: T) => boolean): Promise<T> {
  let value = await read();
  for (let i = 0; i < 90 && !done(value); i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    value = await read();
  }
  return value;
}

const user = (await db.auth.admin.createUser({ email: `clock-${randomUUID().slice(0, 8)}@lifecycle.example`, email_confirm: true })).data.user;
const clock = await stripe.testHelpers.testClocks.create({ frozen_time: Math.floor(Date.now() / 1000) });
const advance = async (to: number) => {
  await stripe.testHelpers.testClocks.advance(clock.id, { frozen_time: to });
  await until(() => stripe.testHelpers.testClocks.retrieve(clock.id), (c) => c.status === "ready");
};

try {
  const { priceIds } = await ensureCatalog(stripe);
  const customer = await stripe.customers.create({ test_clock: clock.id, email: user.email, metadata: { user_id: user.id } });
  const card = await stripe.paymentMethods.attach("pm_card_visa", { customer: customer.id });
  const sub = await stripe.subscriptions.create({
    customer: customer.id,
    currency: "eur",
    default_payment_method: card.id,
    items: [{ price: priceIds.month }],
    metadata: { user_id: user.id },
  });
  const row = async () => (await db.from("subscriptions").select("*").eq("stripe_subscription_id", sub.id).maybeSingle()).data;
  const pro = async () => (await db.rpc("has_pro", { p_user: user.id })).data as boolean;

  let state = await until(row, (r) => Boolean(r?.last_paid_invoice_id));
  check("first invoice paid, plan stored", state?.status === "active" && state.currency === "eur" && (await pro()));
  const first = state.last_paid_invoice_id;

  const periodEnd = () => stripe.subscriptions.retrieve(sub.id).then((s) => s.items.data[0].current_period_end);
  await advance((await periodEnd()) + 2 * 3600);
  state = await until(row, (r) => r.last_paid_invoice_id !== first);
  check("renewal invoice paid", state.last_paid_invoice_id !== first && (await pro()), state.last_paid_invoice_id);

  const payments = await stripe.invoicePayments.list({ invoice: state.last_paid_invoice_id });
  await stripe.refunds.create({ payment_intent: payments.data[0].payment.payment_intent as string });
  state = await until(row, (r) => Boolean(r.refunded_invoice_id));
  check("charge refunded takes the plan away", state.refunded_invoice_id === state.latest_invoice_id && !(await pro()));

  const bad = await stripe.paymentMethods.attach("pm_card_chargeCustomerFail", { customer: customer.id });
  await stripe.subscriptions.update(sub.id, { default_payment_method: bad.id });
  await advance((await periodEnd()) + 2 * 3600);
  state = await until(row, (r) => Boolean(r.payment_failed_at) && r.status === "past_due");
  check("payment failed is recorded and the plan is past due", state.status === "past_due" && Boolean(state.payment_failed_at) && !(await pro()), state.status);

  await stripe.subscriptions.cancel(sub.id);
  state = await until(row, (r) => r.status === "canceled");
  check("subscription deleted", state.status === "canceled" && !(await pro()));

  const events = await stripe.events.list({ limit: 100, types: ["invoice.paid"] });
  const event = events.data.find((e) => (e.data.object as any).id === first)!;
  const payload = JSON.stringify(event);
  const replay = await fetch(`${apiUrl}/webhooks/stripe`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": Stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET! }),
    },
    body: payload,
  });
  const answer: any = await replay.json();
  check("the first invoice.paid, sent again, is not applied twice", answer.outcome === "duplicate" && (await row()).status === "canceled", JSON.stringify(answer));
} finally {
  await stripe.testHelpers.testClocks.del(clock.id);
  await db.auth.admin.deleteUser(user.id);
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
