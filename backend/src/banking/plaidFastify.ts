// The webhook route: verify first, then act. The body is read raw because the signature covers its exact bytes.
import type { FastifyInstance } from "fastify";
import { WebhookError, syncItem, type LedgerStore, type PlaidClient } from "./plaid.js";

type Verify = (raw: Buffer, header: string | undefined) => Promise<void>;

export function registerPlaidWebhook(
  app: FastifyInstance,
  opts: { path: string; verify: Verify; client: PlaidClient; store: LedgerStore; accessTokenFor: (itemId: string) => Promise<string | null> },
) {
  app.register(async (scope) => {
    scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
    scope.post(opts.path, async (request, reply) => {
      const raw = request.body as Buffer;
      try {
        await opts.verify(raw, request.headers["plaid-verification"] as string | undefined);
      } catch (err) {
        if (err instanceof WebhookError) return reply.code(401).send({ error: err.code });
        throw err;
      }
      let event: { webhook_type?: unknown; webhook_code?: unknown; item_id?: unknown };
      try {
        event = JSON.parse(raw.toString("utf8"));
      } catch {
        return reply.code(400).send({ error: "bad-json" });
      }
      if (event.webhook_type === "TRANSACTIONS" && event.webhook_code === "SYNC_UPDATES_AVAILABLE" && typeof event.item_id === "string") {
        const accessToken = await opts.accessTokenFor(event.item_id);
        if (!accessToken) return reply.code(404).send({ error: "unknown-item" });
        const result = await syncItem(opts.client, opts.store, { itemId: event.item_id, accessToken });
        return { ok: true, ...result };
      }
      return { ok: true, ignored: true };
    });
  });
}
