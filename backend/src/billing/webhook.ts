import Stripe from "stripe";

/** What one Stripe event changes. The database applies it once, in the same transaction as the event id. */
export interface Change {
  subscription?: {
    id: string;
    user_id: string;
    customer_id: string;
    status: string;
    price_id: string | null;
    interval: string | null;
    currency: string | null;
    current_period_end: string | null;
    cancel_at: string | null;
    latest_invoice_id: string | null;
    synced_at: string;
  };
  paid_invoice_id?: string;
  failed_invoice_id?: string;
  refunded_invoice_id?: string;
  identity?: { user_id: string; session_id: string; status: string; last_error_code: string | null };
}

export interface BillingStore {
  userForCustomer(customerId: string): Promise<string | null>;
  applyEvent(eventId: string, type: string, change: Change): Promise<"applied" | "duplicate">;
}

/** The parts of the Stripe SDK the handler reads from, so tests can hand it a small stand-in. */
export interface StripeReads {
  subscriptions: { retrieve(id: string): Promise<any> };
  invoicePayments: { list(params: any): Promise<{ data: any[] }> };
  identity: { verificationSessions: { retrieve(id: string): Promise<any> } };
}

const idOf = (value: any): string | null => (typeof value === "string" ? value : (value?.id ?? null));
const iso = (seconds: number | null | undefined): string | null =>
  seconds ? new Date(seconds * 1000).toISOString() : null;

/** Throws unless the Stripe-Signature header matches these exact bytes. */
export function verifyEvent(rawBody: Buffer, signature: string | undefined, secret: string): Stripe.Event {
  return Stripe.webhooks.constructEvent(rawBody, signature ?? "", secret) as Stripe.Event;
}

// Events can arrive late or out of order, so the subscription is read back from Stripe instead of
// trusting the copy inside the event.
async function subscriptionChange(id: string, stripe: StripeReads, store: BillingStore): Promise<Change | null> {
  const syncedAt = new Date().toISOString();
  const sub = await stripe.subscriptions.retrieve(id);
  const customerId = idOf(sub.customer)!;
  const userId: string | null = sub.metadata?.user_id ?? (await store.userForCustomer(customerId));
  if (!userId) return null; // a subscription this app did not create

  const item = sub.items.data[0];
  const periodEnd = item?.current_period_end ?? sub.current_period_end;
  return {
    subscription: {
      id: sub.id,
      user_id: userId,
      customer_id: customerId,
      status: sub.status,
      price_id: item?.price?.id ?? null,
      interval: item?.price?.recurring?.interval ?? null,
      currency: sub.currency ?? null,
      current_period_end: iso(periodEnd),
      cancel_at: iso(sub.cancel_at ?? (sub.cancel_at_period_end ? periodEnd : null)),
      latest_invoice_id: idOf(sub.latest_invoice),
      synced_at: syncedAt,
    },
  };
}

export async function buildChange(event: any, stripe: StripeReads, store: BillingStore): Promise<Change | null> {
  const object = event.data.object;

  switch (event.type) {
    case "checkout.session.completed": {
      if (object.mode !== "subscription" || !object.subscription) return null;
      return subscriptionChange(idOf(object.subscription)!, stripe, store);
    }
    case "invoice.paid":
    case "invoice.payment_failed": {
      const subId = idOf(object.parent?.subscription_details?.subscription ?? object.subscription);
      if (!subId) return null;
      const change = await subscriptionChange(subId, stripe, store);
      if (!change) return null;
      if (event.type === "invoice.paid") change.paid_invoice_id = object.id;
      else change.failed_invoice_id = object.id;
      return change;
    }
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return subscriptionChange(object.id, stripe, store);
    case "charge.refunded": {
      // `refunded` is true only for a full refund; a partial one leaves the plan alone
      if (!object.refunded || !object.payment_intent) return null;
      const payments = await stripe.invoicePayments.list({
        payment: { type: "payment_intent", payment_intent: idOf(object.payment_intent) },
        expand: ["data.invoice"],
      });
      const invoice = payments.data[0]?.invoice;
      const subId = idOf(invoice?.parent?.subscription_details?.subscription);
      if (!invoice || !subId) return null;
      const change = await subscriptionChange(subId, stripe, store);
      if (change) change.refunded_invoice_id = invoice.id;
      return change;
    }
    case "identity.verification_session.verified":
    case "identity.verification_session.requires_input":
    case "identity.verification_session.canceled": {
      const session = await stripe.identity.verificationSessions.retrieve(object.id);
      const userId = session.metadata?.user_id;
      if (!userId) return null;
      return {
        identity: {
          user_id: userId,
          session_id: session.id,
          status: session.status,
          last_error_code: session.last_error?.code ?? null,
        },
      };
    }
    default:
      return null;
  }
}

export async function handleEvent(
  event: any,
  stripe: StripeReads,
  store: BillingStore
): Promise<"applied" | "duplicate" | "ignored"> {
  const change = await buildChange(event, stripe, store);
  if (!change) return "ignored";
  return store.applyEvent(event.id, event.type, change);
}
