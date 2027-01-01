// Mutation check for the membership layer: plant one fault, run the suite that should notice, put the file back.
//   node tests/mutants-membership.mjs         faults caught by the logic tests (no database)
//   node tests/mutants-membership.mjs --db    plus faults caught by the database tests (local Supabase)
// A database fault is applied by re-running migration 003 with the fault in it, then re-running the real one.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const container = process.env.SUPABASE_DB_CONTAINER ?? "supabase_db_autoflow-pro";
const migration = join(root, "migrations", "003_membership.sql");

const suite = (name) =>
  spawnSync(process.execPath, [join(root, "node_modules", "tsx", "dist", "cli.mjs"), join("tests", name)], {
    cwd: root,
    encoding: "utf8",
    timeout: 240_000,
  });

const applySql = (sql) =>
  execFileSync("docker", ["exec", "-i", container, "psql", "-U", "postgres", "-q", "-v", "ON_ERROR_STOP=1"], {
    input: sql,
    stdio: ["pipe", "ignore", "pipe"],
  });

const logic = [
  ["the webhook skips the signature check", "src/billing/webhook.ts",
    'return Stripe.webhooks.constructEvent(rawBody, signature ?? "", secret) as Stripe.Event;', "return JSON.parse(rawBody.toString()) as Stripe.Event;"],
  ["the event's own copy of the subscription is trusted for a partial refund", "src/billing/webhook.ts",
    "if (!object.refunded || !object.payment_intent) return null;", "if (!object.payment_intent) return null;"],
  ["410 is not followed by a full resync", "src/calendar/sync.ts",
    "error.status === 410 && token", "error.status === 411 && token"],
  ["nothing is retried", "src/calendar/google.ts",
    "if (!retryable || attempt >= tries)", "if (true)"],
  ["a taken event id is an error", "src/calendar/google.ts",
    'if (error instanceof GoogleApiError && error.status === 409) return "exists";', ""],
  ["only the first page is read", "src/calendar/sync.ts", "} while (pageToken);", "} while (false);"],
  ["deleted events stay in the mirror", "src/calendar/sync.ts",
    "if (token) await store.applyChanges(userId, live, removed);", "if (token) await store.applyChanges(userId, live, []);"],
  ["the sync token is saved before the changes", "src/calendar/sync.ts",
    "  const live = pulled.items", "  await store.saveSyncToken(userId, pulled.nextSyncToken);\n  await store.applyChanges(userId, [], []);\n  throw new Error(\"x\");\n  const live = pulled.items"],
];

const database = [
  ["the badge trigger allows every caller", "IF current_user IN ('anon', 'authenticated') THEN", "IF current_user = 'nobody' THEN"],
  ["a redelivered event is applied again", "  IF NOT FOUND THEN\n    RETURN 'duplicate';", "  IF FALSE THEN\n    RETURN 'duplicate';"],
  ["public mail domains are accepted", "IF EXISTS (SELECT 1 FROM public.public_mail_domains p WHERE p.domain = v_domain) THEN", "IF FALSE THEN"],
  ["anyone can approve an affiliation", "IF v.id IS NULL OR NOT public.is_company_admin(v.company_id) THEN", "IF v.id IS NULL THEN"],
  ["a refund keeps the plan", "AND (s.refunded_invoice_id IS NULL OR s.refunded_invoice_id IS DISTINCT FROM s.latest_invoice_id)", ""],
];

const gate = ["the plan gate lets everyone through", "src/api/membership.ts", "if (!(await hasPro(request.user!.id))) {", "if (false) {"];

let caught = 0;
let total = 0;
function report(name, result) {
  total += 1;
  const noticed = result.status !== 0;
  if (noticed) caught += 1;
  console.log(`  ${noticed ? "caught" : "MISSED"}  ${name}`);
}

function withFault(file, from, to, run) {
  const path = join(root, file);
  const original = readFileSync(path, "utf8");
  const normal = original.replace(/\r\n/g, "\n");
  if (normal.split(from).length !== 2) throw new Error(`fault text not found exactly once in ${file}: ${from}`);
  writeFileSync(path, normal.replace(from, to));
  try {
    return run();
  } finally {
    writeFileSync(path, original);
  }
}

for (const [name, file, from, to] of logic) report(name, withFault(file, from, to, () => suite("test-membership-logic.ts")));

if (process.argv.includes("--db")) {
  report(gate[0], withFault(gate[1], gate[2], gate[3], () => suite("test-membership-db.ts")));
  const sql = readFileSync(migration, "utf8").replace(/\r\n/g, "\n");
  for (const [name, from, to] of database) {
    if (sql.split(from).length !== 2) throw new Error(`fault text not found exactly once in the migration: ${from}`);
    applySql(sql.replace(from, to));
    try {
      report(name, suite("test-membership-db.ts"));
    } finally {
      applySql(sql);
    }
  }
}

console.log(`\n${caught} of ${total} planted faults caught`);
process.exit(caught === total ? 0 : 1);
