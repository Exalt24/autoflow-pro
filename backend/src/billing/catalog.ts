import type Stripe from "stripe";
import { CURRENCIES, INTERVALS, PRICES, PRODUCT_NAME, lookupKey, type Interval } from "./plans.js";

export interface Catalog {
  priceIds: Record<Interval, string>;
  portalConfigurationId: string;
}

/** Creates the product, the two prices and the portal settings if they are not there yet. Safe to run again. */
export async function ensureCatalog(stripe: Stripe): Promise<Catalog> {
  const existing = await stripe.prices.list({ lookup_keys: INTERVALS.map(lookupKey), active: true });
  let productId = existing.data[0]?.product as string | undefined;
  const priceIds = {} as Record<Interval, string>;

  for (const interval of INTERVALS) {
    const found = existing.data.find((p) => p.lookup_key === lookupKey(interval));
    if (found) {
      priceIds[interval] = found.id;
      continue;
    }
    productId ??= (await stripe.products.create({ name: PRODUCT_NAME })).id;
    const [base, ...others] = CURRENCIES;
    const price = await stripe.prices.create({
      product: productId,
      lookup_key: lookupKey(interval),
      currency: base,
      unit_amount: PRICES[interval][base],
      recurring: { interval },
      currency_options: Object.fromEntries(others.map((c) => [c, { unit_amount: PRICES[interval][c] }])),
    });
    priceIds[interval] = price.id;
  }

  const features: Stripe.BillingPortal.ConfigurationCreateParams.Features = {
    invoice_history: { enabled: true },
    payment_method_update: { enabled: true },
    subscription_cancel: { enabled: true, mode: "at_period_end" },
    subscription_update: {
      enabled: true,
      default_allowed_updates: ["price"],
      // charges the difference today; "create_prorations" previewed two years at once on a monthly to annual switch
      proration_behavior: "always_invoice",
      products: [{ product: productId!, prices: INTERVALS.map((i) => priceIds[i]) }],
    },
  };
  const configurations = await stripe.billingPortal.configurations.list({ active: true, limit: 100 });
  const found = configurations.data.find((c) => c.metadata?.app === "autoflow-pro");
  const portal = found
    ? await stripe.billingPortal.configurations.update(found.id, { features })
    : await stripe.billingPortal.configurations.create({ metadata: { app: "autoflow-pro" }, features });

  return { priceIds, portalConfigurationId: portal.id };
}
