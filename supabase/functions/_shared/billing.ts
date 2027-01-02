// What the app sells, and the one way a Stripe subscription becomes app access.
// Shared by the `billing` function (checkout + manage/cancel) and the
// `stripe-webhook` function.

import Stripe from "npm:stripe@17.7.0";
import { createClient } from "npm:@supabase/supabase-js@2";

// The prices printed on the landing page and in the app. Checkout refuses to
// start unless Stripe's price matches these exactly, so nobody can be charged
// an amount the site didn't show.
export const PLANS = {
  monthly: { amount: 29700, currency: "usd", interval: "month", env: "STRIPE_PRICE_MONTHLY" },
  yearly: { amount: 99700, currency: "usd", interval: "year", env: "STRIPE_PRICE_YEARLY" },
} as const;
export type Plan = keyof typeof PLANS;
export const APP_TAG = "taxdeed";

// past_due keeps access while Stripe retries the card; if the retries fail Stripe
// moves the subscription to canceled/unpaid and access ends.
const HAS_ACCESS = new Set(["active", "trialing", "past_due"]);

export const STRIPE_KEY = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
// Automated tests point this at a local stand-in for Stripe. Never set in production.
const testApi = Deno.env.get("STRIPE_TEST_API_BASE");
const testUrl = testApi ? new URL(testApi) : null;
export const stripe = new Stripe(STRIPE_KEY || "sk_not_configured", {
  apiVersion: "2024-06-20" as Stripe.LatestApiVersion,
  httpClient: Stripe.createFetchHttpClient(),
  maxNetworkRetries: 2,
  ...(testUrl
    ? { host: testUrl.hostname, port: testUrl.port, protocol: testUrl.protocol.replace(":", "") as "http" }
    : {}),
});

export const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

// supabase-js returns failures instead of throwing; throw so callers can't miss one.
export async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return data as T;
}

export const idOf = (v: unknown): string | null =>
  typeof v === "string" ? v : v && typeof v === "object" && "id" in v ? String((v as { id: unknown }).id) : null;

const matchesPlan = (price: Stripe.Price | null | undefined, plan: Plan) => {
  const p = PLANS[plan];
  return !!price && price.type === "recurring" && price.currency === p.currency &&
    price.unit_amount === p.amount && price.recurring?.interval === p.interval &&
    (price.recurring?.interval_count ?? 1) === 1 && price.recurring?.usage_type !== "metered";
};

// Only this product's subscriptions open the app: the same Stripe account may
// one day sell something else.
export const isOurs = (sub: Stripe.Subscription) =>
  sub.metadata?.app === APP_TAG ||
  sub.items.data.some((i) => matchesPlan(i.price, "monthly") || matchesPlan(i.price, "yearly"));

const priceCache = new Map<Plan, string>();
// The Stripe price for a plan: the configured id if there is one, otherwise the
// single active price on the account with exactly this amount and interval.
export async function priceFor(plan: Plan): Promise<string> {
  const cached = priceCache.get(plan);
  if (cached) return cached;
  const configured = Deno.env.get(PLANS[plan].env);
  let id: string;
  if (configured) {
    const price = await stripe.prices.retrieve(configured);
    if (!price.active || !matchesPlan(price, plan)) throw new Error(`${PLANS[plan].env} does not match the advertised ${plan} price`);
    id = price.id;
  } else {
    const found: string[] = [];
    for await (const price of stripe.prices.list({ active: true, type: "recurring", limit: 100 })) {
      if (matchesPlan(price, plan)) found.push(price.id);
    }
    if (found.length !== 1) throw new Error(`expected one active Stripe price for ${plan}, found ${found.length}; set ${PLANS[plan].env}`);
    id = found[0];
  }
  priceCache.set(plan, id);
  return id;
}

export async function ourSubscriptions(customer: string): Promise<Stripe.Subscription[]> {
  const subs: Stripe.Subscription[] = [];
  for await (const s of stripe.subscriptions.list({ customer, status: "all", limit: 100 })) if (isOurs(s)) subs.push(s);
  return subs;
}
export const hasAccess = (s: Stripe.Subscription) => HAS_ACCESS.has(s.status);

// When the paid period ends. Stripe's API versions since 2025-03-31 keep this on the
// subscription's item instead of the subscription, so read either.
export const periodEnd = (s: Stripe.Subscription): string | null => {
  const item = s.items.data[0] as { current_period_end?: number } | undefined;
  const at = s.current_period_end ?? item?.current_period_end;
  return at ? new Date(at * 1000).toISOString() : null;
};

// Re-read a customer from Stripe and make the app match. Reading current state,
// instead of trusting the event that woke us, makes repeats, late deliveries and
// out-of-order events harmless.
export async function syncCustomer(customer: string, hint: { user?: string | null; email?: string | null } = {}) {
  const asOf = new Date().toISOString();
  const subs = await ourSubscriptions(customer);
  if (!subs.length) return "ignored";
  subs.sort((a, b) => Number(hasAccess(b)) - Number(hasAccess(a)) || b.created - a.created);
  const best = subs[0];
  let email = hint.email ?? null;
  const user = hint.user ?? best.metadata?.user_id ?? null;
  if (!email) {
    const c = await stripe.customers.retrieve(customer);
    if (!c.deleted) email = c.email;
  }
  return await rpc<string>("apply_stripe_subscription", {
    p_customer: customer,
    p_user: user && UUID_RE.test(user) ? user : null,
    p_email: email,
    p_subscription: best.id,
    p_status: best.status,
    p_interval: best.items.data[0]?.price?.recurring?.interval ?? null,
    p_period_end: periodEnd(best),
    p_cancel_at_end: best.cancel_at_period_end || !!best.cancel_at,
    p_entitled: hasAccess(best),
    p_as_of: asOf,
  });
}
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
