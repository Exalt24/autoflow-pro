/** One paid plan, billed monthly or yearly, priced in three currencies (minor units). */
export const CURRENCIES = ["gbp", "usd", "eur"] as const;
export const INTERVALS = ["month", "year"] as const;
export type Currency = (typeof CURRENCIES)[number];
export type Interval = (typeof INTERVALS)[number];

export const PRODUCT_NAME = "AutoFlow Pro";

export const PRICES: Record<Interval, Record<Currency, number>> = {
  month: { gbp: 1200, usd: 1500, eur: 1400 },
  year: { gbp: 12000, usd: 15000, eur: 14000 },
};

export const lookupKey = (interval: Interval): string => `autoflow_pro_${interval}ly_v1`;

export function parseChoice(body: unknown): { interval: Interval; currency: Currency } | null {
  const { interval, currency } = (body ?? {}) as { interval?: string; currency?: string };
  if (!INTERVALS.includes(interval as Interval) || !CURRENCIES.includes(currency as Currency)) return null;
  return { interval: interval as Interval, currency: currency as Currency };
}
