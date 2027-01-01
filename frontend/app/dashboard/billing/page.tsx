"use client";

import { useCallback, useEffect, useState } from "react";
import { BadgeCheck } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { apiRequest } from "@/lib/api";

type Currency = "gbp" | "usd" | "eur";
type Interval = "month" | "year";

interface Membership {
  plan: "free" | "pro";
  prices: Record<Interval, Record<Currency, number>>;
  subscription?: {
    status: string;
    billing_interval: Interval;
    currency: Currency;
    current_period_end?: string;
    cancel_at?: string;
    payment_failed_at?: string;
  };
  identity: { verified: boolean; status?: string };
  calendar: {
    available: boolean;
    connected: boolean;
    lastSyncedAt?: string;
    events: { google_event_id: string; summary?: string; starts_at?: string }[];
  };
}

const money = (minor: number, currency: Currency) =>
  new Intl.NumberFormat("en-GB", { style: "currency", currency, maximumFractionDigits: 0 }).format(minor / 100);
const day = (value: string) => new Date(value).toLocaleDateString("en-GB", { dateStyle: "medium" });

const IDENTITY_TEXT: Record<string, string> = {
  processing: "Stripe is checking your document.",
  requires_input: "The check needs another try.",
  canceled: "The last check was cancelled.",
};

export default function BillingPage() {
  const [data, setData] = useState<Membership>();
  const [currency, setCurrency] = useState<Currency>("gbp");
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback(
    () =>
      apiRequest<Membership>("/membership")
        .then(setData)
        .catch((error) => setMessage(error.message)),
    []
  );

  useEffect(() => {
    load();
    // plan and badge arrive by webhook a few seconds after Stripe sends the browser back
    const back = /(checkout=success|identity=returned|portal=returned)/.test(window.location.search);
    if (!back) return;
    let left = 15;
    const timer = setInterval(() => {
      load();
      if ((left -= 1) === 0) clearInterval(timer);
    }, 2000);
    return () => clearInterval(timer);
  }, [load]);

  async function go(name: string, path: string, body?: unknown, method = "POST") {
    setBusy(name);
    setMessage("");
    try {
      const result = await apiRequest<{ url?: string }>(path, {
        method,
        body: body ? JSON.stringify(body) : undefined,
      });
      if (result.url) {
        window.location.assign(result.url);
        return;
      }
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Something went wrong");
    }
    setBusy("");
  }

  if (!data) return <p className="text-sm text-gray-600">{message || "Loading your plan..."}</p>;
  const { subscription, identity, calendar } = data;
  const subscribed = subscription && subscription.status !== "canceled";

  return (
    <div className="max-w-3xl space-y-6">
      {message && (
        <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {message}
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle>
            Your plan: <span data-testid="plan">{data.plan === "pro" ? "Pro" : "Free"}</span>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {subscribed ? (
            <>
              <p className="text-sm text-gray-700" data-testid="subscription">
                {subscription.billing_interval === "year" ? "Annual" : "Monthly"} plan in{" "}
                {subscription.currency.toUpperCase()}, {subscription.status}
                {subscription.cancel_at
                  ? `, ends ${day(subscription.cancel_at)}`
                  : subscription.current_period_end && `, renews ${day(subscription.current_period_end)}`}
              </p>
              {subscription.payment_failed_at && (
                <p className="text-sm text-red-700">The last payment failed. Update your card under Manage billing.</p>
              )}
              <Button onClick={() => go("portal", "/billing/portal")} loading={busy === "portal"}>
                Manage billing
              </Button>
            </>
          ) : (
            <>
              <p className="text-sm text-gray-600">Pro adds Google Calendar sync for scheduled runs.</p>
              <label className="flex items-center gap-2 text-sm">
                Currency
                <select
                  aria-label="Currency"
                  className="rounded-md border border-gray-300 px-2 py-1"
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value as Currency)}
                >
                  <option value="gbp">GBP</option>
                  <option value="usd">USD</option>
                  <option value="eur">EUR</option>
                </select>
              </label>
              <div className="flex flex-wrap gap-3">
                <Button
                  onClick={() => go("month", "/billing/checkout", { interval: "month", currency })}
                  loading={busy === "month"}
                >
                  Monthly {money(data.prices.month[currency], currency)}
                </Button>
                <Button
                  variant="outline"
                  onClick={() => go("year", "/billing/checkout", { interval: "year", currency })}
                  loading={busy === "year"}
                >
                  Annual {money(data.prices.year[currency], currency)}
                </Button>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Identity check</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {identity.verified ? (
            <p data-testid="verified-badge" className="flex items-center gap-2 text-sm font-medium text-green-700">
              <BadgeCheck className="h-5 w-5" /> Identity verified
            </p>
          ) : (
            <>
              <p className="text-sm text-gray-600" data-testid="identity-status">
                {(identity.status && IDENTITY_TEXT[identity.status]) ||
                  "Verify a photo ID to show a verified badge."}
              </p>
              <Button onClick={() => go("identity", "/identity/session")} loading={busy === "identity"}>
                Verify my identity
              </Button>
            </>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Google Calendar</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {data.plan !== "pro" ? (
            <p className="text-sm text-gray-600" data-testid="calendar-locked">
              Calendar sync is part of the Pro plan.
            </p>
          ) : !calendar.available ? (
            <p className="text-sm text-gray-600">Calendar sync is turned off here.</p>
          ) : !calendar.connected ? (
            <Button onClick={() => go("connect", "/calendar/connect")} loading={busy === "connect"}>
              Connect Google Calendar
            </Button>
          ) : (
            <>
              <p className="text-sm text-gray-600">
                Scheduled runs are written to your calendar.
                {calendar.lastSyncedAt && ` Last synced ${new Date(calendar.lastSyncedAt).toLocaleTimeString("en-GB")}.`}
              </p>
              <div className="flex gap-3">
                <Button onClick={() => go("sync", "/calendar/sync")} loading={busy === "sync"}>
                  Sync now
                </Button>
                <Button variant="outline" onClick={() => go("off", "/calendar", undefined, "DELETE")}>
                  Disconnect
                </Button>
              </div>
              <ul data-testid="calendar-events" className="divide-y divide-gray-100 text-sm">
                {calendar.events.map((e) => (
                  <li key={e.google_event_id} className="flex justify-between py-2">
                    <span>{e.summary ?? "Untitled"}</span>
                    <span className="text-gray-500">{e.starts_at && new Date(e.starts_at).toLocaleString("en-GB")}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
