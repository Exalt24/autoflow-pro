// LIFESPAN: permanent
// The optional bearer token on the GraphQL server (backend/src/graphql/server.ts, accessToken), over real HTTP with the
// in-memory store: no header, a wrong token and a token of the wrong length get 401 with an UNAUTHENTICATED error, the
// right token gets data, /health stays open, and a server built without a token stays open.
// Run: npm run test:graphql-auth
import type { RunLauncher } from "../src/temporal/client.js";
import { buildServer } from "../src/graphql/server.js";
import { MemoryRunStore } from "../src/graphql/store.js";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n      ${detail}`}`);
  if (!ok) failed++;
};

const launcher: RunLauncher = {
  async start(input) {
    return { workflowId: `run-${input.runId}` };
  },
  async cancel() {},
  async status() {
    throw new Error("not used");
  },
};

const query = { query: "query { workflows(first: 5) { edges { node { id } } } }" };

async function post(app: Awaited<ReturnType<typeof buildServer>>, authorization?: string) {
  const res = await app.inject({
    method: "POST",
    url: "/graphql",
    headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
    payload: JSON.stringify(query),
  });
  return { status: res.statusCode, body: res.json() as { data?: unknown; errors?: Array<{ extensions?: { code?: string } }> } };
}

async function main() {
  const guarded = await buildServer({ store: new MemoryRunStore(), launcher, accessToken: "s3cret-token" });
  const open = await buildServer({ store: new MemoryRunStore(), launcher });

  const none = await post(guarded);
  check("no authorization header gets 401 with UNAUTHENTICATED", none.status === 401 && none.body.errors?.[0]?.extensions?.code === "UNAUTHENTICATED", JSON.stringify(none));

  const wrong = await post(guarded, "Bearer not-the-token");
  check("a wrong token of the same length class gets 401", wrong.status === 401, JSON.stringify(wrong));

  const short = await post(guarded, "Bearer x");
  check("a token of another length gets 401 and does not throw", short.status === 401, JSON.stringify(short));

  const bare = await post(guarded, "s3cret-token");
  check("the right token without the Bearer word gets 401", bare.status === 401, JSON.stringify(bare));

  const good = await post(guarded, "Bearer s3cret-token");
  check("the right bearer token gets data", good.status === 200 && good.body.data !== undefined && !good.body.errors, JSON.stringify(good));

  const health = await guarded.inject({ method: "GET", url: "/health" });
  check("/health stays open on a guarded server", health.statusCode === 200);

  const unguarded = await post(open);
  check("a server built without a token stays open", unguarded.status === 200 && !unguarded.body.errors, JSON.stringify(unguarded));

  await guarded.close();
  await open.close();
  console.log(failed === 0 ? "ALL PASSED" : `${failed} FAILED`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
