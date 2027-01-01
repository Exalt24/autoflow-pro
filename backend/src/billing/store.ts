import { supabase } from "../config/supabase.js";
import type { BillingStore, Change } from "./webhook.js";

// the generated Database type does not list the membership tables
const db = supabase as any;

export const billingStore: BillingStore = {
  async userForCustomer(customerId) {
    const { data, error } = await db
      .from("billing_customers")
      .select("user_id")
      .eq("stripe_customer_id", customerId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return data?.user_id ?? null;
  },
  async applyEvent(eventId: string, type: string, change: Change) {
    const { data, error } = await db.rpc("apply_stripe_event", {
      p_event_id: eventId,
      p_type: type,
      p_change: change,
    });
    if (error) throw new Error(error.message);
    return data;
  },
};

export async function hasPro(userId: string): Promise<boolean> {
  const { data, error } = await db.rpc("has_pro", { p_user: userId });
  if (error) throw new Error(error.message);
  return data === true;
}
