// Subscribe and manage/cancel, for the signed-in account.
//
//   POST { action: "checkout", plan: "monthly" | "yearly" } -> { url }  Stripe Checkout
//   POST { action: "portal" }                               -> { url }  Stripe customer portal
//
// Called from the browser with the user's session. Deployed with verify_jwt=false
// because it checks the session itself (and has to answer CORS preflights).
// Needs STRIPE_SECRET_KEY. Until that is set it answers "not_configured" and
// nothing can be charged. Card details only ever go to Stripe.

import Stripe from "npm:stripe@17.7.0";
import {
  APP_TAG, db, hasAccess, idOf, ourSubscriptions, Plan, PLANS, priceFor, rpc, stripe, STRIPE_KEY, syncCustomer,
} from "../_shared/billing.ts";

const LIVE_APP = "https://taxdeed.app";
const ALLOWED = new Set([LIVE_APP, "https://www.taxdeed.app"]);
const isLocal = (o: string) => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);

Deno.serve(async (req) => {
  const from = req.headers.get("origin") ?? "";
  const origin = ALLOWED.has(from) || isLocal(from) ? from : LIVE_APP;
  const headers = {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
    "Content-Type": "application/json",
  };
  const reply = (status: number, body: Record<string, unknown>) => new Response(JSON.stringify(body), { status, headers });

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return reply(405, { error: "method_not_allowed" });
  if (!STRIPE_KEY) return reply(503, { error: "not_configured", message: "Online checkout isn't open yet." });

  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  const { data: auth } = token ? await db.auth.getUser(token) : { data: { user: null } };
  const user = auth?.user;
  if (!user) return reply(401, { error: "signed_out", message: "Sign in first, then try again." });

  let body: { action?: unknown; plan?: unknown };
  try { body = await req.json(); } catch { return reply(400, { error: "bad_request", message: "Invalid request." }); }

  try {
    const { data: profile, error } = await db.from("profiles")
      .select("plan, plan_expires_at, stripe_customer, billing_entitled").eq("id", user.id).maybeSingle();
    if (error) throw new Error(error.message);
    if (!profile) return reply(409, { error: "no_workspace", message: "Your account is still being set up. Reload and try again." });
    const back = `${origin}/app/`;

    if (body.action === "portal") {
      if (!profile.stripe_customer) return reply(409, { error: "no_subscription", message: "There's no subscription on this account." });
      const session = await stripe.billingPortal.sessions.create({
        customer: profile.stripe_customer, return_url: `${back}?billing=1`, configuration: await portalConfiguration(),
      });
      return reply(200, { url: session.url });
    }

    if (body.action === "checkout") {
      const plan = body.plan as Plan;
      if (!Object.hasOwn(PLANS, String(body.plan))) return reply(400, { error: "bad_plan", message: "Pick monthly or yearly." });
      // Access given by hand (or anything else with no end date) has nothing to buy.
      if (profile.plan === "pro" && !profile.plan_expires_at && !profile.billing_entitled) {
        return reply(409, { error: "already_active", message: "You already have Full access." });
      }
      let customer: string | null = profile.stripe_customer;
      if (customer) {
        // Never sell a second subscription: ask Stripe, not our copy.
        if ((await ourSubscriptions(customer)).some(hasAccess)) {
          await syncCustomer(customer, { user: user.id, email: user.email });
          return reply(409, { error: "already_active", message: "You already have a subscription. Use Manage billing to change it." });
        }
        // An abandoned checkout tab can't be paid once a new one is open.
        for await (const s of stripe.checkout.sessions.list({ customer, status: "open", limit: 100 })) {
          await stripe.checkout.sessions.expire(s.id);
        }
      } else {
        const created = await stripe.customers.create(
          { email: user.email, metadata: { app: APP_TAG, user_id: user.id } },
          { idempotencyKey: `taxdeed-customer-${user.id}` },
        );
        customer = await rpc<string>("link_stripe_customer", { p_user: user.id, p_customer: created.id });
      }
      const p = PLANS[plan];
      const params: Stripe.Checkout.SessionCreateParams = {
        mode: "subscription",
        customer: customer!,
        client_reference_id: user.id,
        line_items: [{ price: await priceFor(plan), quantity: 1 }],
        allow_promotion_codes: true,
        metadata: { app: APP_TAG, user_id: user.id },
        subscription_data: { metadata: { app: APP_TAG, user_id: user.id } },
        custom_text: { submit: { message: `Renews at $${p.amount / 100} every ${p.interval} until you cancel. Cancel any time in Settings, under Manage billing.` } },
        success_url: `${back}?upgraded=1`,
        cancel_url: back,
      };
      const session = await stripe.checkout.sessions.create(params);
      return reply(200, { url: session.url });
    }
    return reply(400, { error: "bad_request", message: "Unknown action." });
  } catch (e) {
    console.error("billing error:", (e as Error).message);
    return reply(502, { error: "stripe", message: "Billing isn't responding right now. Nothing was charged. Please try again in a minute." });
  }
});

// What a customer can do in Stripe's portal: cancel (keeping what they paid
// for until the period ends), change card, see invoices. Made once, then reused.
let portalId: string | null = null;
async function portalConfiguration(): Promise<string> {
  if (portalId) return portalId;
  for await (const c of stripe.billingPortal.configurations.list({ active: true, limit: 100 })) {
    if (c.metadata?.app === APP_TAG) return (portalId = c.id);
  }
  const made = await stripe.billingPortal.configurations.create({
    business_profile: { headline: "Tax Deed Radar billing" },
    metadata: { app: APP_TAG },
    features: {
      subscription_cancel: { enabled: true, mode: "at_period_end" },
      payment_method_update: { enabled: true },
      invoice_history: { enabled: true },
      customer_update: { enabled: true, allowed_updates: ["email", "address", "name"] },
    },
  }, { idempotencyKey: "taxdeed-portal-v1" });
  return (portalId = idOf(made)!);
}
