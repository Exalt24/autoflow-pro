// The GraphQL server: graphql-yoga mounted on Fastify.
// Why Yoga and not Apollo Server: it is built on web standard Request/Response, has a ready Fastify handler and plain
// plugin hooks (used here for the depth limit), and is one small package; Apollo Server would need its Fastify
// integration package and a separate plugin API for the same result.
import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { GraphQLError } from "graphql";
import { createSchema, createYoga, maskError, type Plugin } from "graphql-yoga";
import { reportError } from "../monitoring/sentry.js";
import type { RunLauncher } from "../temporal/client.js";
import { createContext, type GraphQLContext } from "./context.js";
import { depthLimitRule } from "./depthLimit.js";
import { resolvers } from "./resolvers.js";
import type { RunStore } from "./store.js";
import { typeDefs } from "./typeDefs.js";

export const DEFAULT_MAX_DEPTH = 6;

export interface ServerOptions {
  store: RunStore;
  launcher: RunLauncher;
  maxDepth?: number;
  // When set, every /graphql request must carry `authorization: Bearer <token>`; /health stays open. The demo server
  // reads it from DEMO_ACCESS_TOKEN so the phone client has a real sign in to talk to. Unset keeps the API open.
  accessToken?: string;
}

function sameToken(given: string | undefined, expected: string): boolean {
  const a = Buffer.from(given ?? "");
  const b = Buffer.from(`Bearer ${expected}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function buildSchema() {
  return createSchema<GraphQLContext>({ typeDefs, resolvers: resolvers as never });
}

export async function buildServer(opts: ServerOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: 256 * 1024 });
  const depthPlugin: Plugin = {
    onValidate({ addValidationRule }) {
      addValidationRule(depthLimitRule(opts.maxDepth ?? DEFAULT_MAX_DEPTH));
    },
  };
  const yoga = createYoga<object, GraphQLContext>({
    schema: buildSchema(),
    graphqlEndpoint: "/graphql",
    landingPage: false,
    logging: false,
    // An error that is not a GraphQLError is a bug: the client sees "Unexpected error." and no stack.
    // The same masking, plus a report to Sentry (a no-op unless monitoring is on) so the bug is not only hidden from the client.
    maskedErrors: {
      maskError(error, message, isDev) {
        const original = (error as { originalError?: unknown }).originalError ?? error;
        // A GraphQLError is something the API chose to tell the client (bad input, not found); only the rest is a bug.
        if (!(original instanceof GraphQLError)) reportError(original, { source: "graphql" });
        return maskError(error, message, isDev);
      },
    },
    context: () => createContext(opts.store, opts.launcher),
    plugins: [depthPlugin],
  });

  const required = opts.accessToken;
  if (required) {
    app.addHook("onRequest", async (req, reply) => {
      if (!req.url.startsWith("/graphql") || req.method === "OPTIONS") return;
      if (!sameToken(req.headers.authorization, required)) {
        return reply.status(401).send({ errors: [{ message: "Sign in required", extensions: { code: "UNAUTHENTICATED" } }] });
      }
    });
  }

  app.get("/health", async () => ({ status: "ok", service: "autoflow-graphql" }));

  app.route({
    url: yoga.graphqlEndpoint,
    method: ["GET", "POST", "OPTIONS"],
    handler: async (req, reply) => {
      const response = await yoga.handleNodeRequestAndResponse(req, reply);
      response.headers.forEach((value, key) => reply.header(key, value));
      reply.status(response.status);
      reply.send(response.body);
      return reply;
    },
  });

  return app;
}
