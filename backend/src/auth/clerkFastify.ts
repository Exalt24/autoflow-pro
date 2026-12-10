import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from "fastify";
import { z } from "zod";
import { ClerkAuthError, readSessionToken, type ClerkSession, createClerkVerifier } from "./clerk.js";
import { SvixError, verifySvixSignature } from "./svix.js";

declare module "fastify" {
  interface FastifyRequest {
    clerk?: ClerkSession;
  }
}

type Verifier = ReturnType<typeof createClerkVerifier>;

/**
 * preHandler that requires a valid Clerk session. Every failure is the same 401 body so the
 * response says nothing about which check failed; the reason goes to the log only. When the key
 * set cannot be fetched the answer is 503, because the caller did nothing wrong and should retry.
 */
export function requireClerkSession(verifier: Verifier): preHandlerAsyncHookHandler {
  return async function (request: FastifyRequest, reply: FastifyReply) {
    try {
      request.clerk = await verifier.verify(readSessionToken(request.headers));
    } catch (err) {
      if (err instanceof ClerkAuthError) {
        request.log.info({ reason: err.code }, "clerk session refused");
        if (err.code === "keys-unavailable") return reply.code(503).send({ error: "Sign-in keys are unavailable, try again" });
        return reply.code(401).send({ error: "Not signed in" });
      }
      throw err;
    }
  };
}

/** Server-side entitlement: the session's `fea` claim must carry the feature. 403, not 401, because the user is known. */
export function requireFeature(feature: string): preHandlerAsyncHookHandler {
  return async function (request, reply) {
    if (!request.clerk) return reply.code(401).send({ error: "Not signed in" });
    if (!request.clerk.features.has(feature)) return reply.code(403).send({ error: "Your plan does not include this" });
  };
}

export interface WebhookStore {
  /** Returns true when this id was new and is now claimed; false when it was already claimed. One atomic step. */
  claim(id: string): Promise<boolean>;
  /** Gives the claim back when handling failed, so the retry is processed. */
  release(id: string): Promise<void>;
}

const eventSchema = z.object({ type: z.string().min(1), data: z.record(z.string(), z.unknown()) });
export type ClerkEvent = z.infer<typeof eventSchema>;

/**
 * POST route for Clerk webhooks. Order: raw bytes, signature and timestamp, then the body is
 * parsed and checked against a schema, then the delivery id is claimed once, then the handler runs.
 * 400 for a bad signature or body (Svix retries only non-2xx, and a forged one should not be retried
 * into success), 200 for a duplicate, 500 when the handler throws after the claim is given back.
 */
export function registerClerkWebhook(
  app: FastifyInstance,
  opts: { path: string; secret: string; store: WebhookStore; handle: (event: ClerkEvent) => Promise<void>; now?: () => number },
) {
  app.register(async (scope) => {
    scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
    scope.post(opts.path, async (request, reply) => {
      const raw = request.body as Buffer;
      let delivery: { id: string };
      try {
        delivery = verifySvixSignature(opts.secret, raw, request.headers as never, { now: opts.now });
      } catch (err) {
        if (err instanceof SvixError) {
          request.log.warn({ reason: err.code }, "clerk webhook refused");
          return reply.code(400).send({ error: "Invalid webhook" });
        }
        throw err;
      }

      let event: ClerkEvent;
      try {
        event = eventSchema.parse(JSON.parse(raw.toString("utf8")));
      } catch {
        return reply.code(400).send({ error: "Invalid webhook" });
      }

      if (!(await opts.store.claim(delivery.id))) return reply.code(200).send({ duplicate: true });
      try {
        await opts.handle(event);
      } catch (err) {
        await opts.store.release(delivery.id);
        request.log.error({ err }, "clerk webhook handler failed");
        return reply.code(500).send({ error: "Handler failed" });
      }
      return reply.code(200).send({ ok: true });
    });
  });
}

/** In-memory store for tests and a single process. A real deployment uses a unique key in Postgres. */
export class MemoryWebhookStore implements WebhookStore {
  private readonly seen = new Set<string>();
  async claim(id: string) {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    return true;
  }
  async release(id: string) {
    this.seen.delete(id);
  }
}
