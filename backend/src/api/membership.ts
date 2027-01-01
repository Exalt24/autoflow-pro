import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import Stripe from "stripe";
import { authenticate } from "../middleware/authenticate.js";
import { supabase } from "../config/supabase.js";
import { ensureCatalog, type Catalog } from "../billing/catalog.js";
import { PRICES, parseChoice } from "../billing/plans.js";
import { billingStore, hasPro } from "../billing/store.js";
import { handleEvent, verifyEvent } from "../billing/webhook.js";
import { calendarConfig, syncUser } from "../calendar/service.js";
import { GoogleCalendar, TOKEN_URL } from "../calendar/google.js";
import { encrypt, readState, signState } from "../calendar/secret.js";

const db = supabase as any;
const appUrl = () => process.env.APP_URL || "http://localhost:3000";
const redirectUri = () =>
  process.env.GOOGLE_REDIRECT_URI || `http://localhost:${process.env.PORT || 4000}/api/calendar/callback`;
// only calendars this app creates, never the user's own ones
const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.app.created";

let client: Stripe | null = null;
let catalog: Promise<Catalog> | null = null;

function stripe(): Stripe | null {
  if (!process.env.STRIPE_SECRET_KEY) return null;
  client ??= new Stripe(process.env.STRIPE_SECRET_KEY);
  return client;
}

function catalogFor(api: Stripe): Promise<Catalog> {
  catalog ??= ensureCatalog(api).catch((error) => {
    catalog = null;
    throw error;
  });
  return catalog;
}

async function requirePro(request: FastifyRequest, reply: FastifyReply) {
  if (!(await hasPro(request.user!.id))) {
    return reply.code(402).send({ error: "Google Calendar sync is part of the Pro plan", upgrade: true });
  }
}

async function customerFor(api: Stripe, userId: string, email: string): Promise<string> {
  const { data } = await db.from("billing_customers").select("stripe_customer_id").eq("user_id", userId).maybeSingle();
  if (data) return data.stripe_customer_id;
  const customer = await api.customers.create(
    { email, metadata: { user_id: userId } },
    { idempotencyKey: `autoflow-customer-${userId}` }
  );
  await db.from("billing_customers").upsert({ user_id: userId, stripe_customer_id: customer.id });
  return customer.id;
}

const off = (reply: FastifyReply, what: string) => reply.code(503).send({ error: `${what} is not configured` });

export async function membershipRoutes(fastify: FastifyInstance) {
  fastify.get("/membership", { preHandler: authenticate }, async (request) => {
    const userId = request.user!.id;
    const [pro, subscription, profile, verification, connection, events] = await Promise.all([
      hasPro(userId),
      db.from("subscriptions").select("status, billing_interval, currency, current_period_end, cancel_at, payment_failed_at")
        .eq("user_id", userId).order("synced_at", { ascending: false }).limit(1).maybeSingle(),
      db.from("profiles").select("identity_verified").eq("user_id", userId).maybeSingle(),
      db.from("identity_verifications").select("status, last_error_code").eq("user_id", userId).maybeSingle(),
      db.from("calendar_connections").select("last_synced_at").eq("user_id", userId).maybeSingle(),
      db.from("calendar_events").select("google_event_id, summary, starts_at").eq("user_id", userId)
        .order("starts_at", { ascending: false }).limit(10),
    ]);
    return {
      plan: pro ? "pro" : "free",
      prices: PRICES,
      subscription: subscription.data,
      identity: { verified: profile.data?.identity_verified === true, ...verification.data },
      calendar: {
        available: calendarConfig() !== null,
        connected: Boolean(connection.data),
        lastSyncedAt: connection.data?.last_synced_at ?? null,
        events: events.data ?? [],
      },
    };
  });

  fastify.post("/billing/checkout", { preHandler: authenticate }, async (request, reply) => {
    const api = stripe();
    if (!api) return off(reply, "Billing");
    const choice = parseChoice(request.body);
    if (!choice) return reply.code(400).send({ error: "interval must be month or year, currency gbp, usd or eur" });

    const userId = request.user!.id;
    const customer = await customerFor(api, userId, request.user!.email);
    const current = await api.subscriptions.list({ customer, limit: 1 });
    if (current.data.length) {
      return reply.code(409).send({ error: "You already have a subscription. Use Manage billing to change it." });
    }
    const { priceIds } = await catalogFor(api);
    const session = await api.checkout.sessions.create({
      mode: "subscription",
      customer,
      client_reference_id: userId,
      currency: choice.currency,
      // without this Stripe converts to the buyer's local currency, and the plan is priced in these three
      adaptive_pricing: { enabled: false },
      line_items: [{ price: priceIds[choice.interval], quantity: 1 }],
      subscription_data: { metadata: { user_id: userId } },
      success_url: `${appUrl()}/dashboard/billing?checkout=success`,
      cancel_url: `${appUrl()}/dashboard/billing?checkout=cancelled`,
    });
    return { url: session.url };
  });

  fastify.post("/billing/portal", { preHandler: authenticate }, async (request, reply) => {
    const api = stripe();
    if (!api) return off(reply, "Billing");
    const { data } = await db.from("billing_customers").select("stripe_customer_id")
      .eq("user_id", request.user!.id).maybeSingle();
    if (!data) return reply.code(404).send({ error: "No billing account yet" });
    const session = await api.billingPortal.sessions.create({
      customer: data.stripe_customer_id,
      configuration: (await catalogFor(api)).portalConfigurationId,
      return_url: `${appUrl()}/dashboard/billing?portal=returned`,
    });
    return { url: session.url };
  });

  fastify.post("/identity/session", { preHandler: authenticate }, async (request, reply) => {
    const api = stripe();
    if (!api) return off(reply, "Identity");
    const userId = request.user!.id;
    const { data: profile } = await db.from("profiles").select("identity_verified").eq("user_id", userId).maybeSingle();
    if (profile?.identity_verified) return reply.code(409).send({ error: "Your identity is already verified" });

    const session = await api.identity.verificationSessions.create({
      type: "document",
      metadata: { user_id: userId },
      return_url: `${appUrl()}/dashboard/billing?identity=returned`,
    });
    const saved = await db.from("identity_verifications").upsert({
      user_id: userId,
      session_id: session.id,
      status: session.status,
      last_error_code: null,
      updated_at: new Date().toISOString(),
    });
    if (saved.error) throw new Error(saved.error.message);
    return { url: session.url };
  });

  fastify.post("/calendar/connect", { preHandler: [authenticate, requirePro] }, async (request, reply) => {
    const config = calendarConfig();
    if (!config) return off(reply, "Google Calendar");
    const query = new URLSearchParams({
      client_id: config.google.clientId,
      redirect_uri: redirectUri(),
      response_type: "code",
      access_type: "offline",
      prompt: "consent",
      scope: CALENDAR_SCOPE,
      state: signState(request.user!.id, config.key),
    });
    return { url: `https://accounts.google.com/o/oauth2/v2/auth?${query}` };
  });

  // Google sends the browser here, so the signed state carries the identity instead of a bearer token.
  fastify.get("/calendar/callback", async (request, reply) => {
    const config = calendarConfig();
    if (!config) return off(reply, "Google Calendar");
    const { code, state } = request.query as { code?: string; state?: string };
    const userId = state ? readState(state, config.key) : null;
    if (!userId || !code) return reply.code(400).send({ error: "Invalid or expired connection request" });
    if (!(await hasPro(userId))) return reply.code(402).send({ error: "Google Calendar sync is part of the Pro plan" });

    const res = await fetch(config.google.tokenUrl ?? TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri(),
        client_id: config.google.clientId,
        client_secret: config.google.clientSecret,
      }),
    });
    const token: any = await res.json();
    if (!res.ok || !token.refresh_token) return reply.code(400).send({ error: "Google did not grant offline access" });

    const calendar = await new GoogleCalendar(config.google, token.refresh_token).createCalendar("AutoFlow Pro runs");
    const saved = await db.from("calendar_connections").upsert({
      user_id: userId,
      calendar_id: calendar.id,
      refresh_token_encrypted: encrypt(token.refresh_token, config.key),
      sync_token: null,
    });
    if (saved.error) throw new Error(saved.error.message);
    return reply.redirect(`${appUrl()}/dashboard/billing?calendar=connected`);
  });

  fastify.post("/calendar/sync", { preHandler: [authenticate, requirePro] }, async (request, reply) => {
    const result = await syncUser(request.user!.id);
    if (!result) return reply.code(404).send({ error: "Connect Google Calendar first" });
    return result;
  });

  // Not gated by plan: someone who stops paying can still take their Google access back.
  fastify.delete("/calendar", { preHandler: authenticate }, async (request) => {
    for (const table of ["calendar_connections", "calendar_events"]) {
      const { error } = await db.from(table).delete().eq("user_id", request.user!.id);
      if (error) throw new Error(error.message);
    }
    return { connected: false };
  });

  // Stripe signs the exact bytes it sent, so this route keeps the body unparsed and is not rate limited.
  await fastify.register(async (raw) => {
    raw.removeAllContentTypeParsers();
    raw.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

    raw.post("/webhooks/stripe", { config: { rateLimit: false } }, async (request, reply) => {
      const api = stripe();
      const secret = process.env.STRIPE_WEBHOOK_SECRET;
      if (!api || !secret) return off(reply, "The Stripe webhook");

      let event;
      try {
        const signature = request.headers["stripe-signature"] as string | undefined;
        event = verifyEvent(request.body as Buffer, signature, secret);
      } catch {
        return reply.code(400).send({ error: "Invalid signature" });
      }
      // an error here answers 500 and Stripe delivers the event again later
      const outcome = await handleEvent(event, api, billingStore);
      request.log.info?.({ eventId: event.id, type: event.type, outcome }, "stripe event");
      return { received: true, outcome };
    });
  });
}
