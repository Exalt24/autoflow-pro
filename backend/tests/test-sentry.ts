// LIFESPAN: permanent
// Error monitoring (backend/src/monitoring/sentry.ts) without a network: with no DSN nothing is started and no id comes
// back; with a DSN and an in-memory transport, a bug inside a GraphQL resolver reaches Sentry while the client still sees
// the masked "Unexpected error.", and an input mistake by the client (a user error) is not reported.
// Run: npm run test:sentry
import type { RunLauncher } from "../src/temporal/client.js";
import { buildServer } from "../src/graphql/server.js";
import { MemoryRunStore } from "../src/graphql/store.js";
import { flushMonitoring, initMonitoring, monitoringEnabled, reportError } from "../src/monitoring/sentry.js";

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

class BrokenStore extends MemoryRunStore {
  override async listWorkflows(): Promise<never> {
    throw new Error("database connection reset by peer");
  }
}

const post = async (app: Awaited<ReturnType<typeof buildServer>>, query: string) =>
  (await app.inject({ method: "POST", url: "/graphql", headers: { "content-type": "application/json" }, payload: JSON.stringify({ query }) })).json() as {
    errors?: Array<{ message: string }>;
  };

async function main() {
  delete process.env.SENTRY_DSN;
  check("with no DSN monitoring stays off", initMonitoring() === false && monitoringEnabled() === false);
  check("with monitoring off an error gets no event id", reportError(new Error("x")) === null);

  const sent: string[] = [];
  const memoryTransport = () => ({
    send: async (envelope: unknown) => {
      // Sentry also sends housekeeping envelopes (client reports); only an error event counts here.
      const text = JSON.stringify(envelope);
      if (text.includes('"type":"event"')) sent.push(text);
      return {};
    },
    flush: async () => true,
  });
  const on = initMonitoring({ dsn: "https://public@o0.ingest.de.sentry.io/1", release: "autoflow-pro-api@test", environment: "test", transport: memoryTransport as never });
  check("with a DSN monitoring starts", on === true && monitoringEnabled() === true);

  const broken = await buildServer({ store: new BrokenStore(), launcher });
  const bug = await post(broken, "query { workflows(first: 5) { edges { node { id } } } }");
  await flushMonitoring(2000);
  check("the client still sees the masked message", bug.errors?.[0]?.message === "Unexpected error.", JSON.stringify(bug));
  const bugEvents = sent.filter((s) => s.includes("database connection reset by peer"));
  check("the resolver bug reached Sentry once", bugEvents.length === 1, `events: ${bugEvents.length}`);
  check("the event carries the release", bugEvents[0]?.includes("autoflow-pro-api@test") === true);

  const before = sent.length;
  const ok = await buildServer({ store: new MemoryRunStore(), launcher });
  const mistake = await post(ok, "query { workflows(first: 100000) { edges { node { id } } } }");
  await flushMonitoring(2000);
  check("a client mistake is answered as a user error", (mistake.errors?.length ?? 0) > 0, JSON.stringify(mistake));
  check("a client mistake is not reported", sent.length === before, `new events: ${sent.length - before}\n${sent.slice(before).map((s) => s.slice(0, 600)).join("\n")}`);

  console.log(failed ? `\n${failed} FAILED` : "\nall passed");
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
