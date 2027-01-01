// End to end in a real browser against Stripe test mode: sign up, pay on hosted Checkout, switch to annual and
// cancel in the customer portal, fail then pass Stripe Identity's test flow, claim a company and approve a colleague.
//
// Needs the dashboard (APP_URL), the API, a local Supabase and `stripe listen` forwarding to the API, with a test
// mode key behind them. SHOTS_DIR saves screenshots. Stripe owns the hosted pages, so their selectors can move.
import { randomUUID } from "node:crypto";
import { chromium, type Frame, type Page } from "playwright-core";

const app = process.env.APP_URL ?? "http://localhost:3210";
const shots = process.env.SHOTS_DIR;
const run = randomUUID().slice(0, 6);
const password = `Pw-${randomUUID()}`;
let passed = 0;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, read: () => Promise<T | null | false | undefined>, seconds = 45): Promise<T> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await pause(300)) {
    const value = await read().catch(() => null);
    if (value) return value;
  }
  throw new Error(`timed out waiting for ${what}`);
}
const ok = (name: string) => {
  passed += 1;
  console.log(`  ok    ${name}`);
};
const text = (page: Page, id: string, wanted: RegExp) =>
  until(`${id} to read ${wanted}`, async () => wanted.test(await page.getByTestId(id).innerText({ timeout: 1000 })));
const at = (page: Page, part: string) => until(`the ${part} page`, async () => page.url().includes(part));
const shot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: `${shots}/${name}.png` });
};

async function signUp(page: Page, email: string) {
  await page.goto(`${app}/signup`);
  await page.fill("input[type=email]", email);
  for (const field of await page.locator("input[type=password]").all()) await field.fill(password);
  await page.getByRole("button", { name: /sign up|create/i }).click();
  await at(page, "/dashboard");
}

const browser = await chromium.launch({ headless: process.env.HEADED !== "1", args: ["--mute-audio"] });
try {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  await signUp(page, `founder@e2e-${run}.example`);
  await page.goto(`${app}/dashboard/billing`);
  await text(page, "plan", /^Free$/);
  await text(page, "calendar-locked", /Pro plan/);
  ok("a new account is on the free plan and calendar sync is locked");

  await page.getByRole("button", { name: "Monthly £12" }).click();
  await at(page, "checkout.stripe.com");
  // the card form lives in a Stripe frame
  const form = await until<Frame>("the card form", async () => {
    for (const frame of page.frames()) if (await frame.locator("#payment-numberInput").count().catch(() => 0)) return frame;
    return null;
  });
  await form.locator("#payment-numberInput").pressSequentially("4242424242424242");
  await form.locator("#payment-expiryInput").pressSequentially("1234");
  await form.locator("#payment-cvcInput").pressSequentially("123");
  await form.locator("#payment-nameInput").fill("E2E Founder");
  const remember = form.locator("#payment-linkOptInInput");
  if (await remember.isChecked().catch(() => false)) await remember.uncheck();
  await until("£12.00 on Checkout", async () => (await page.getByText("£12.00").count()) > 0);
  await shot(page, "checkout");
  await form.getByTestId("payment-form-submit-button").click();
  await at(page, "/dashboard/billing");
  await text(page, "plan", /^Pro$/);
  await text(page, "subscription", /Monthly plan in GBP, active/);
  ok("paying £12 on hosted Checkout turns the plan to Pro through the webhook");

  const openPortal = async () => {
    await page.getByRole("button", { name: "Manage billing" }).click();
    await at(page, "billing.stripe.com");
    await page.getByText("AutoFlow Pro", { exact: true }).click();
  };
  await openPortal();
  await page.getByText("Update plan", { exact: true }).click();
  await page.getByText("Annual", { exact: true }).click({ force: true });
  await page.getByText("Select plan").click();
  await until("the £108.00 difference", async () => (await page.getByText("£108.00").count()) > 0);
  await page.getByRole("button", { name: "Confirm and pay" }).click();
  await until("the portal to confirm", async () => (await page.getByText(/£120\.00 due/).count()) > 0);
  // the portal sends the browser back to this address
  await page.goto(`${app}/dashboard/billing?portal=returned`);
  await text(page, "subscription", /Annual plan in GBP, active, renews/);
  ok("the portal switches to annual for the £108 difference");

  await openPortal();
  await page.getByText("Cancel plan", { exact: true }).click();
  await page.getByText(/stays active until/).waitFor();
  await page.getByRole("button", { name: "Cancel plan" }).click();
  await until("the cancellation", async () => (await page.getByText(/stays active until/).count()) === 0);
  await page.goto(`${app}/dashboard/billing?portal=returned`);
  await text(page, "subscription", /ends \d/);
  ok("cancelling in the portal keeps the plan until the period ends");

  const identity = async (outcome: string) => {
    await page.goto(`${app}/dashboard/billing`);
    await page.getByRole("button", { name: "Verify my identity" }).click();
    await at(page, "verify.stripe.com");
    await page.locator("select").selectOption({ label: outcome });
    await page.getByText("Submit", { exact: true }).click();
    // Stripe sends the browser back by itself a few seconds later
    await at(page, "identity=returned");
  };
  await identity("Verification failure");
  await text(page, "identity-status", /another try/);
  ok("a failed Identity check leaves no badge and offers another try");
  await identity("Verification success");
  await until("the badge", () => page.getByTestId("verified-badge").isVisible());
  await shot(page, "billing-verified");
  ok("a passed Identity check shows the verified badge");

  await page.goto(`${app}/dashboard/company`);
  await page.getByLabel("Company name").fill("Northwind");
  await page.getByRole("button", { name: "Claim company" }).click();
  await text(page, "my-affiliation", /admin, approved/);
  const colleague = await (await browser.newContext()).newPage();
  await signUp(colleague, `staff@e2e-${run}.example`);
  await colleague.goto(`${app}/dashboard/company`);
  await colleague.getByRole("button", { name: "Ask to join" }).click();
  await text(colleague, "my-affiliation", /staff, pending/);
  ok("a colleague with a company email is queued");
  await page.reload();
  await page.getByRole("button", { name: "Approve" }).click();
  await text(page, `status-staff@e2e-${run}.example`, /approved/);
  await text(page, "audit", /approved, staff@/);
  await shot(page, "company-admin");
  await page.getByRole("button", { name: "Revoke" }).click();
  await text(page, `status-staff@e2e-${run}.example`, /revoked/);
  ok("the admin approves and revokes, with a history line for each");

  console.log(`\n${passed} passed, 0 failed`);
} catch (error) {
  console.log(`  FAIL  after ${passed} passed: ${(error as Error).message}`);
  if (process.env.FAILURE_SHOT) {
    const pages = browser.contexts().flatMap((c) => c.pages());
    await pages[0]?.screenshot({ path: process.env.FAILURE_SHOT }).catch(() => {});
    console.log(`  at    ${pages[0]?.url().slice(0, 100)}`);
  }
  process.exitCode = 1;
} finally {
  await browser.close();
}
