// The real billing and webhook functions against Stripe's own sandbox: real checkout
// pages, real subscriptions, and webhooks that Stripe itself signs and sends (passed on
// by Stripe's command-line tool). Test money only; see .github/workflows/stripe-sandbox.yml.
// The one thing it can't do is type a card on Stripe's page: a person does that.
import { test } from "node:test";
import assert from "node:assert/strict";
import Stripe from "stripe";
import { account, call, profile, until } from "./helpers.mjs";

const KEY = process.env.STRIPE_SANDBOX_KEY || "";
assert.match(KEY, /^(sk|rk)_test_/, "this only ever runs with a sandbox key");
const stripe = new Stripe(KEY);
const ORIGIN = { Origin: "http://127.0.0.1:4173" };
const billing = (u, body) => call("billing", body, u.token, ORIGIN);
const newest = async (customer) => (await stripe.checkout.sessions.list({ customer, limit: 1 })).data[0];
// Pay the way the checkout page would: same customer, price and labels, Stripe's test card.
async function subscribe(u, plan) {
  const r = await billing(u, { action: "checkout", plan });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.match(r.body.url, /^https:\/\/checkout\.stripe\.com\//);
  const customer = (await profile(u.id)).stripe_customer, s = await stripe.checkout.sessions.retrieve((await newest(customer)).id, { expand: ["line_items"] });
  const card = await stripe.paymentMethods.attach("pm_card_visa", { customer });
  const sub = await stripe.subscriptions.create({ customer, items: [{ price: s.line_items.data[0].price.id }], default_payment_method: card.id, metadata: s.metadata });
  await until("access after paying", async () => (await profile(u.id)).plan === "pro", 60000);
  return { customer, session: s, sub };
}
const ends = (u) => until("access to end", async () => (await profile(u.id)).plan === "free", 60000);

test("subscribe, see the right price, cancel, keep the paid time, then lose access", async () => {
  const u = await account("sandbox"), { customer, session, sub } = await subscribe(u, "monthly");
  assert.deepEqual([session.mode, session.amount_total, session.currency, session.client_reference_id], ["subscription", 29700, "usd", u.id]);
  assert.match(session.custom_text.submit.message, /Renews at \$297 every month/);
  const ending = (s) => s.current_period_end ?? s.items.data[0].current_period_end;
  let p = await profile(u.id);
  assert.deepEqual([p.billing_status, p.billing_interval, Date.parse(p.billing_period_end) / 1000], ["active", "month", ending(sub)]);
  const again = await billing(u, { action: "checkout", plan: "yearly" }); assert.equal(again.body.error, "already_active");
  const portal = await billing(u, { action: "portal" }); assert.match(portal.body.url, /^https:\/\/billing\.stripe\.com\//);
  await stripe.subscriptions.update(sub.id, { cancel_at_period_end: true });
  p = await until("the cancellation to show", async () => { const x = await profile(u.id); return x.billing_cancel_at_end && x; }, 60000);
  assert.equal(p.plan, "pro");
  await stripe.subscriptions.cancel(sub.id); await ends(u);
  // And back again, yearly, as the same customer.
  const back = await subscribe(u, "yearly"); assert.equal(back.customer, customer); assert.equal(back.session.amount_total, 99700);
  await stripe.subscriptions.cancel(back.sub.id); await ends(u);
});

test("a declined card keeps access while Stripe retries, then ends it", async () => {
  const u = await account("sandboxfail"), { customer, sub } = await subscribe(u, "monthly");
  const bad = await stripe.paymentMethods.attach("pm_card_chargeCustomerFail", { customer });
  await stripe.subscriptions.update(sub.id, { default_payment_method: bad.id });
  // Two seats instead of one makes Stripe charge straight away instead of next month.
  await stripe.subscriptions.update(sub.id, { items: [{ id: sub.items.data[0].id, quantity: 2 }], proration_behavior: "always_invoice", payment_behavior: "allow_incomplete" });
  const p = await until("the failed payment to show", async () => { const x = await profile(u.id); return x.billing_status === "past_due" && x; }, 60000);
  assert.equal(p.plan, "pro");
  await stripe.subscriptions.cancel(sub.id); await ends(u);
});
