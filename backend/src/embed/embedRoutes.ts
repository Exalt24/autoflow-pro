import { readFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { EmbedAuthError, type EmbedAuth, type Session } from "./embedAuth.js";

export const runStatusSchema = z.object({
  workflowId: z.string().min(1),
  name: z.string().min(1).max(120),
  status: z.enum(["running", "succeeded", "failed"]),
  stepsDone: z.number().int().min(0),
  stepsTotal: z.number().int().min(0),
  updatedAt: z.string(),
});
export type RunStatus = z.infer<typeof runStatusSchema>;

export interface EmbedRoutesOptions {
  auth: EmbedAuth;
  /** Looks a run up by workflow id. The id comes from the session, never from the request. */
  getStatus: (workflowId: string, session: Session) => Promise<RunStatus | null>;
  /** This API's own origin, for the same-origin POST the frame makes. */
  publicOrigin: string;
  /** Folder holding frame.js, widget.js and sdk.js. */
  assetsDir?: string;
}

const ASSETS = new Set(["frame.js", "widget.js", "sdk.js"]);

export function registerEmbedRoutes(app: FastifyInstance, opts: EmbedRoutesOptions) {
  const assetsDir = opts.assetsDir ?? path.join(process.cwd(), "src", "embed", "public");
  const allOrigins = new Set(Object.values(opts.auth.partners).flatMap((p) => p.origins));

  /** An Origin header, when one is sent, must be this API itself or one of the partner's own origins. */
  const originAllowed = (origin: string | undefined, partnerId?: string): boolean => {
    if (origin === undefined) return true; // not a browser cross-origin call (server to server, curl)
    if (origin === opts.publicOrigin) return true;
    if (partnerId) return opts.auth.partners[partnerId]?.origins.includes(origin) ?? false;
    return allOrigins.has(origin);
  };
  const cors = (req: FastifyRequest, reply: FastifyReply) => {
    const origin = req.headers.origin;
    if (origin && allOrigins.has(origin)) {
      reply.header("access-control-allow-origin", origin).header("vary", "Origin");
    }
  };

  app.options("/embed/*", async (req, reply) => {
    const origin = req.headers.origin;
    if (!origin || !allOrigins.has(origin)) return reply.code(403).send();
    return reply
      .code(204)
      .header("access-control-allow-origin", origin)
      .header("access-control-allow-methods", "GET, POST")
      .header("access-control-allow-headers", "content-type, authorization")
      .header("access-control-max-age", "600")
      .header("vary", "Origin")
      .send();
  });

  // The frame page. Only the partner's own origins may put it in a frame, said by the browser's own header.
  app.get("/embed/frame", async (req, reply) => {
    const partnerId = String((req.query as Record<string, unknown>).partner ?? "");
    const partner = Object.hasOwn(opts.auth.partners, partnerId) ? opts.auth.partners[partnerId]! : undefined;
    if (!partner) return reply.code(404).type("text/plain").send("Unknown partner");
    const csp = [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      `frame-ancestors ${partner.origins.join(" ")}`,
    ].join("; ");
    const parents = JSON.stringify(partner.origins).replace(/"/g, "&quot;");
    return reply
      .header("content-security-policy", csp)
      .header("cache-control", "no-store")
      .header("referrer-policy", "no-referrer")
      .header("x-content-type-options", "nosniff")
      .type("text/html; charset=utf-8")
      .send(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Run status</title></head>` +
          `<body data-parents="${parents}"><autoflow-run-status id="w"></autoflow-run-status>` +
          `<script src="/embed/assets/widget.js"></script><script src="/embed/assets/frame.js"></script></body></html>`,
      );
  });

  app.get("/embed/assets/:file", async (req, reply) => {
    const file = (req.params as { file: string }).file;
    if (!ASSETS.has(file)) return reply.code(404).send();
    const body = await readFile(path.join(assetsDir, file));
    return reply.type("text/javascript; charset=utf-8").header("cache-control", "no-cache").header("x-content-type-options", "nosniff").send(body);
  });

  // Token exchange: the partner token in, a 15 minute session out.
  app.post("/embed/session", async (req, reply) => {
    cors(req, reply);
    const parsed = z.object({ token: z.string().min(10).max(4096) }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "token required" });
    try {
      const result = await opts.auth.exchange(parsed.data.token);
      if (!originAllowed(req.headers.origin, result.partnerId)) {
        // The token was good but a page of some other origin is presenting it.
        req.log.warn({ origin: req.headers.origin, partner: result.partnerId }, "embed token presented from another origin");
        return reply.code(403).send({ error: "origin not allowed" });
      }
      return { session: result.session, expiresAt: result.expiresAt };
    } catch (err) {
      if (err instanceof EmbedAuthError) {
        req.log.info({ reason: err.code }, "embed token refused");
        return reply.code(401).send({ error: "invalid token" });
      }
      throw err;
    }
  });

  app.get("/embed/run-status", async (req, reply) => {
    cors(req, reply);
    const header = req.headers.authorization;
    const m = header ? /^Bearer\s+(\S+)$/.exec(header) : null;
    let session: Session;
    try {
      session = await opts.auth.readSession(m?.[1]);
    } catch {
      return reply.code(401).send({ error: "invalid session" });
    }
    if (!originAllowed(req.headers.origin, session.partnerId)) return reply.code(403).send({ error: "origin not allowed" });
    const status = await opts.getStatus(session.workflowId, session);
    if (!status) return reply.code(404).send({ error: "no such run" });
    return runStatusSchema.parse(status);
  });
}
