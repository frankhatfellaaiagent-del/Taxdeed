// Subscribe -> access -> cancel, and everything that can go wrong in between:
// the real billing + webhook functions and database, a stand-in Stripe.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { account, admin, call, FN, newEmail, profile, signIn, signup } from "./helpers.mjs";
import { startFakeStripe } from "./fake-stripe.mjs";

let stripe;
before(async () => { stripe = await startFakeStripe({ webhookUrl: FN + "stripe-webhook" }); });
after(() => stripe.close());
const ORIGIN = { Origin: "http://127.0.0.1:4173" };
const checkout = (u, plan = "monthly") => call("billing", { action: "checkout", plan }, u.token, ORIGIN);
const sessionOf = (r) => stripe.db.sessions[r.body.url.split("/pay/")[1]];
async function subscriber(who, plan) {
  const u = await account(who), r = await checkout(u, plan);
  assert.equal(r.status, 200, JSON.stringify(r));
  u.sub = await stripe.pay(sessionOf(r).id);
  return u;
}

test("checkout charges the advertised price and comes back to the app", async () => {
  const u = await account("price");
  for (const [plan, price, words] of [["monthly", "price_monthly", "$297 every month"], ["yearly", "price_yearly", "$997 every year"]]) {
    const r = await checkout(u, plan), s = sessionOf(r);
    assert.equal(s.price, price); assert.match(s.note, new RegExp("Renews at \\" + words + " until you cancel"));
    assert.equal(s.client_reference_id, u.id); assert.equal(s.success_url, "http://127.0.0.1:4173/app/?upgraded=1");
  }
  const mine = Object.values(stripe.db.sessions).filter((s) => s.client_reference_id === u.id);
  assert.deepEqual(mine.map((s) => s.status), ["expired", "open"]);      // the first tab can no longer be paid
  assert.equal(new Set(mine.map((s) => s.customer)).size, 1);            // one Stripe customer, reused
  assert.equal((await profile(u.id)).plan, "free");                      // opening checkout unlocks nothing
});

test("paying unlocks, cancelling keeps access to the end of the period, then it ends", async () => {
  const u = await subscriber("life");
  let p = await profile(u.id);
  assert.deepEqual([p.plan, p.billing_status, p.billing_interval, p.billing_cancel_at_end, p.plan_expires_at], ["pro", "active", "month", false, null]);
  assert.equal(stripe.db.events.at(-1).status, 200);
  const portal = await call("billing", { action: "portal" }, u.token, ORIGIN);
  assert.equal(portal.status, 200); assert.match(portal.body.url, new RegExp("/portal/" + p.stripe_customer));
  const config = Object.values(stripe.db.configs)[0];
  assert.deepEqual([config.features.subscription_cancel.enabled, config.features.subscription_cancel.mode], ["true", "at_period_end"]);
  u.sub.cancel_at_period_end = true; await stripe.send("customer.subscription.updated", u.sub);
  p = await profile(u.id);
  assert.deepEqual([p.plan, p.billing_cancel_at_end], ["pro", true]);
  u.sub.status = "canceled"; await stripe.send("customer.subscription.deleted", u.sub);
  p = await profile(u.id);
  assert.deepEqual([p.plan, p.billing_status], ["free", "canceled"]);
  // And they can come back, as the same customer.
  const r = await checkout(u, "yearly");
  assert.equal(sessionOf(r).customer, p.stripe_customer);
  await stripe.pay(sessionOf(r).id);
  p = await profile(u.id);
  assert.deepEqual([p.plan, p.billing_interval], ["pro", "year"]);
});

test("repeated, late and out-of-order events change nothing", async () => {
  const u = await subscriber("order");
  const old = structuredClone(u.sub);
  u.sub.status = "canceled"; await stripe.send("customer.subscription.deleted", u.sub);
  await stripe.send("customer.subscription.updated", old);               // a late "active" event
  assert.equal((await profile(u.id)).plan, "free");
  u.sub.status = "active";
  await Promise.all([1, 2, 3, 4, 5].map(() => stripe.send("customer.subscription.updated", u.sub)));
  assert.equal((await profile(u.id)).plan, "pro");
  assert(stripe.db.events.slice(-5).every((e) => e.status === 200));
});

test("a failed renewal keeps access while Stripe retries, then ends it", async () => {
  const u = await subscriber("late");
  u.sub.status = "past_due"; await stripe.send("customer.subscription.updated", u.sub);
  let p = await profile(u.id); assert.deepEqual([p.plan, p.billing_status], ["pro", "past_due"]);
  u.sub.status = "unpaid"; await stripe.send("customer.subscription.updated", u.sub);
  p = await profile(u.id); assert.equal(p.plan, "free");
});

test("the renewal date is saved from either place Stripe keeps it", async () => {
  const u = await subscriber("dates"), at = u.sub.current_period_end;
  const saved = async () => Date.parse((await profile(u.id)).billing_period_end) / 1000;
  assert.equal(await saved(), at);
  // Since 2025-03-31 Stripe's API has the date on the item (as seen in the real sandbox).
  delete u.sub.current_period_end; u.sub.items.data[0].current_period_end = at + 86400;
  await stripe.send("customer.subscription.updated", u.sub);
  assert.equal(await saved(), at + 86400);
});

test("nobody is sold a second subscription", async () => {
  const u = await subscriber("twice"), sessions = Object.keys(stripe.db.sessions).length;
  const again = await checkout(u);
  assert.deepEqual([again.status, again.body.error], [409, "already_active"]);
  assert.equal(Object.keys(stripe.db.sessions).length, sessions);
  // Even if our copy is wrong, Stripe is asked and our copy is repaired.
  await admin.from("profiles").update({ plan: "free", billing_entitled: false }).eq("id", u.id);
  assert.equal((await checkout(u)).status, 409);
  assert.equal((await profile(u.id)).plan, "pro");
});

test("accounts given access by hand are never charged or switched off", async () => {
  const u = await account("comp");
  await admin.from("profiles").update({ plan: "pro" }).eq("id", u.id);
  assert.equal((await checkout(u)).body.error, "already_active");
  assert.equal((await call("billing", { action: "portal" }, u.token)).body.error, "no_subscription");
  await admin.from("profiles").update({ stripe_customer: "cus_comp" }).eq("id", u.id);
  const s = stripe.subscribe("cus_comp", "price_monthly", { status: "incomplete_expired" }); stripe.db.customers.cus_comp = { id: "cus_comp", email: u.email };
  await stripe.send("customer.subscription.updated", s);
  assert.equal((await profile(u.id)).plan, "pro");
});

test("a failed first payment does not end someone's free month; paying replaces it", async () => {
  const email = newEmail("trialpay");
  await signup({ email, code: "FEEDBACK" });
  const u = await signIn(email), r = await checkout(u), s = sessionOf(r);
  const bad = stripe.subscribe(s.customer, "price_monthly", { status: "incomplete", metadata: { app: "taxdeed", user_id: u.id } });
  await stripe.send("customer.subscription.created", bad);
  let p = await profile(u.id); assert.equal(p.plan, "pro"); assert(p.plan_expires_at);
  bad.status = "incomplete_expired";
  await stripe.pay(s.id);
  p = await profile(u.id); assert.deepEqual([p.plan, p.plan_expires_at], ["pro", null]);
});

test("paying with another email still unlocks the right account; another product unlocks nothing", async () => {
  const u = await account("other"), r = await checkout(u), s = sessionOf(r);
  s.customer_details.email = "someone-else@example.test"; await stripe.pay(s.id);
  assert.equal((await profile(u.id)).plan, "pro");
  const v = await account("product");
  const c = { id: "cus_product", email: v.email }; stripe.db.customers[c.id] = c;
  const sub = stripe.subscribe(c.id, "price_other_product");
  await stripe.send("customer.subscription.created", sub);
  assert.equal((await profile(v.id)).plan, "free");
});

test("a payment made before the account exists is held, applied, and still ends on cancel", async () => {
  const email = newEmail("early"), c = { id: "cus_" + Date.now(), email };
  stripe.db.customers[c.id] = c;
  const sub = stripe.subscribe(c.id, "price_monthly");
  assert.match((await stripe.send("customer.subscription.created", sub)).body, /parked/);
  await signup({ email });
  const u = await signIn(email);
  assert.equal(u.profile.plan, "pro");
  sub.status = "canceled"; await stripe.send("customer.subscription.deleted", sub);
  assert.equal((await profile(u.id)).plan, "free");
});

test("forged or unsigned webhooks and signed-out callers are refused", async () => {
  const u = await account("forge");
  const c = { id: "cus_forge", email: u.email }; stripe.db.customers[c.id] = c;
  const sub = stripe.subscribe(c.id, "price_monthly", { metadata: { app: "taxdeed", user_id: u.id } });
  assert.equal((await stripe.send("customer.subscription.created", sub, { secret: "whsec_wrong" })).status, 400);
  assert.equal((await fetch(FN + "stripe-webhook", { method: "POST", body: "{}" })).status, 400);
  assert.equal((await profile(u.id)).plan, "free");
  assert.equal((await call("billing", { action: "checkout", plan: "monthly" })).status, 401);
  assert.equal((await call("billing", { action: "checkout", plan: "monthly" }, "not-a-session")).status, 401);
  assert.equal((await call("billing", { action: "checkout", plan: "free" }, u.token)).status, 400);
});

test("when Stripe is down nothing is charged, nothing breaks and the event is retried", async () => {
  const u = await subscriber("down");
  await stripe.close();
  const r = await checkout(await account("down2"));
  assert.equal(r.status, 502); assert.match(r.body.message, /Nothing was charged/);
  const ev = await stripe.send("customer.subscription.updated", u.sub);
  assert.equal(ev.status, 500);                                           // 500 makes Stripe try again later
  assert.equal((await profile(u.id)).plan, "pro");
  const db = stripe.db;
  stripe = await startFakeStripe({ webhookUrl: FN + "stripe-webhook" }); Object.assign(stripe.db, db);
});
