// Stripe -> app access.
//
// Stripe calls this when someone subscribes, renews, fails to pay or cancels. The
// event is only a nudge: after checking Stripe's signature we re-read that
// customer's subscription from Stripe and make the app match (see syncCustomer).
// So a repeated, late or out-of-order event can't give or remove access wrongly.
//
// Called by Stripe with no user session: deployed with verify_jwt=false and
// protected by the signature check. Needs STRIPE_WEBHOOK_SECRET (this endpoint's
// signing secret) and STRIPE_SECRET_KEY. Any failure answers 500 so Stripe retries.

import Stripe from "npm:stripe@17.7.0";
import { idOf, stripe, STRIPE_KEY, syncCustomer } from "../_shared/billing.ts";

const WEBHOOK_SECRET = Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "";
const cryptoProvider = Stripe.createSubtleCryptoProvider();

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  if (!WEBHOOK_SECRET || !STRIPE_KEY) return new Response("not configured", { status: 500 });
  const sig = req.headers.get("stripe-signature");
  const body = await req.text();
  if (!sig) return new Response("missing signature", { status: 400 });

  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(body, sig, WEBHOOK_SECRET, undefined, cryptoProvider);
  } catch {
    return new Response("signature verification failed", { status: 400 });
  }

  let result = "ignored";
  try {
    if (event.type === "checkout.session.completed") {
      const s = event.data.object as Stripe.Checkout.Session;
      const customer = idOf(s.customer);
      if (s.mode === "subscription" && customer) {
        result = await syncCustomer(customer, {
          user: s.client_reference_id ?? s.metadata?.user_id ?? null,
          email: s.customer_details?.email ?? s.customer_email ?? null,
        });
      }
    } else if (event.type.startsWith("customer.subscription.")) {
      const customer = idOf((event.data.object as Stripe.Subscription).customer);
      if (customer) result = await syncCustomer(customer);
    }
  } catch (e) {
    console.error("webhook handler error:", event.type, (e as Error).message);
    return new Response("handler error", { status: 500 });
  }
  return new Response(JSON.stringify({ received: true, result }), { headers: { "Content-Type": "application/json" } });
});
