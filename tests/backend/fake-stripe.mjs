// A small stateful stand-in for Stripe: the handful of API calls the billing
// functions make, a page to "pay" on, a page to cancel on, and webhooks signed the
// way Stripe signs them. No real Stripe account, key, card or charge is involved.
//
// With STRIPE_MOCK_URL set, every create call is also sent to Stripe's own
// stripe-mock server, which checks it against Stripe's published API definition;
// a request real Stripe would reject as malformed fails here too.
import http from "node:http";
import Stripe from "stripe";

export const WEBHOOK_SECRET = "whsec_local_test_only";
const signer = new Stripe("sk_test_local");

function parseForm(text) {
  const out = {};
  for (const [k, v] of new URLSearchParams(text)) {
    const path = k.replace(/\]/g, "").split("[");
    let at = out;
    path.forEach((p, i) => { if (i === path.length - 1) at[p] = v; else at = at[p] ??= {}; });
  }
  return out;
}

export function startFakeStripe({ port = 4243, webhookUrl }) {
  const db = { customers: {}, subs: {}, sessions: {}, configs: {}, prices: {}, requests: [], events: [], idem: {} };
  const price = (id, amount, interval) => db.prices[id] = { id, object: "price", active: true, type: "recurring", currency: "usd",
    unit_amount: amount, recurring: { interval, interval_count: 1, usage_type: "licensed" } };
  price("price_monthly", 29700, "month"); price("price_yearly", 99700, "year"); price("price_other_product", 4900, "month");
  let n = 0;
  const id = (p) => `${p}_${Date.now().toString(36)}${(++n).toString(36)}`;
  const now = () => Math.floor(Date.now() / 1000);
  const list = (rows) => ({ object: "list", data: rows, has_more: false, url: "/" });

  async function send(type, object, { secret = WEBHOOK_SECRET } = {}) {
    const payload = JSON.stringify({ id: id("evt"), object: "event", type, created: now(), api_version: "2024-06-20", data: { object } });
    const res = await fetch(webhookUrl, { method: "POST", body: payload,
      headers: { "Content-Type": "application/json", "stripe-signature": signer.webhooks.generateTestHeaderString({ payload, secret }) } });
    const event = { type, status: res.status, body: await res.text() };
    db.events.push(event);
    return event;
  }
  function subscribe(customer, priceId, { status = "active", metadata = {} } = {}) {
    const p = db.prices[priceId], s = { id: id("sub"), object: "subscription", customer, status, metadata, created: now(),
      current_period_end: now() + (p.recurring.interval === "year" ? 365 : 30) * 86400, cancel_at_period_end: false, cancel_at: null,
      items: { object: "list", data: [{ id: id("si"), price: p }] } };
    return db.subs[s.id] = s;
  }
  async function pay(sessionId) {
    const s = db.sessions[sessionId];
    if (s.status !== "open") throw new Error("session is " + s.status);
    const sub = subscribe(s.customer, s.price, { metadata: s.sub_metadata });
    Object.assign(s, { status: "complete", payment_status: "paid", subscription: sub.id });
    await send("customer.subscription.created", sub);
    await send("checkout.session.completed", s);
    return sub;
  }

  const routes = {
    "GET /v1/prices": () => list(Object.values(db.prices)),
    "GET /v1/prices/:id": (a) => db.prices[a.id],
    "POST /v1/customers": (a, b) => { const c = { id: id("cus"), object: "customer", email: b.email, metadata: b.metadata || {} }; return db.customers[c.id] = c; },
    "GET /v1/customers/:id": (a) => db.customers[a.id],
    "GET /v1/subscriptions": (a, b, q) => list(Object.values(db.subs).filter((s) => s.customer === q.get("customer"))),
    "GET /v1/checkout/sessions": (a, b, q) => list(Object.values(db.sessions).filter((s) => s.customer === q.get("customer") && s.status === q.get("status"))),
    "POST /v1/checkout/sessions/:id/expire": (a) => Object.assign(db.sessions[a.id], { status: "expired" }),
    "POST /v1/checkout/sessions": (a, b) => {
      const sid = id("cs_test");
      return db.sessions[sid] = { id: sid, object: "checkout.session", mode: b.mode, customer: b.customer, client_reference_id: b.client_reference_id,
        status: "open", payment_status: "unpaid", url: `http://127.0.0.1:${port}/pay/${sid}`, success_url: b.success_url, cancel_url: b.cancel_url,
        price: b.line_items[0].price, sub_metadata: b.subscription_data?.metadata || {}, note: b.custom_text?.submit?.message, customer_details: { email: db.customers[b.customer]?.email } };
    },
    "GET /v1/billing_portal/configurations": () => list(Object.values(db.configs)),
    "POST /v1/billing_portal/configurations": (a, b) => { const c = { id: id("bpc"), object: "billing_portal.configuration", active: true, metadata: b.metadata, features: b.features }; return db.configs[c.id] = c; },
    "POST /v1/billing_portal/sessions": (a, b) => ({ id: id("bps"), object: "billing_portal.session", url: `http://127.0.0.1:${port}/portal/${b.customer}?back=${encodeURIComponent(b.return_url)}` }),
  };
  const match = (method, path) => {
    for (const [key, fn] of Object.entries(routes)) {
      const [m, pattern] = key.split(" ");
      if (m !== method) continue;
      const a = pattern.split("/"), b = path.split("/");
      if (a.length !== b.length) continue;
      const args = {};
      if (a.every((x, i) => x.startsWith(":") ? (args[x.slice(1)] = b[i], true) : x === b[i])) return [fn, args];
    }
  };
  async function conforms(req, text) {
    if (!process.env.STRIPE_MOCK_URL || req.method !== "POST") return null;
    const r = await fetch(process.env.STRIPE_MOCK_URL + req.url, { method: "POST", body: text,
      headers: { Authorization: "Bearer sk_test_123", "Content-Type": "application/x-www-form-urlencoded" } });
    return r.status === 400 ? await r.json() : null;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    let text = ""; for await (const chunk of req) text += chunk;
    const json = (status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    const html = (body) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end(`<!doctype html><title>Test Stripe</title>${body}`); };
    try {
      if (url.pathname.startsWith("/pay/")) {
        const s = db.sessions[url.pathname.slice(5)];
        if (req.method === "POST") { await pay(s.id); res.writeHead(303, { Location: s.success_url }); return res.end(); }
        return html(`<h1>Test checkout</h1><p id="amount">${db.prices[s.price].unit_amount}</p><p id="note">${s.note}</p><form method="post"><button id="pay">Pay</button></form><a id="back" href="${s.cancel_url}">Back</a>`);
      }
      if (url.pathname.startsWith("/portal/")) {
        const customer = url.pathname.slice(8), back = url.searchParams.get("back");
        if (req.method === "POST") {
          for (const s of Object.values(db.subs).filter((x) => x.customer === customer && x.status === "active")) { s.cancel_at_period_end = true; await send("customer.subscription.updated", s); }
          res.writeHead(303, { Location: back }); return res.end();
        }
        return html(`<h1>Test portal</h1><form method="post"><button id="cancel">Cancel subscription</button></form>`);
      }
      const body = parseForm(text);
      db.requests.push({ method: req.method, path: url.pathname, body, auth: req.headers.authorization });
      const hit = match(req.method, url.pathname);
      if (!hit) return json(404, { error: { type: "invalid_request_error", message: `fake Stripe has no ${req.method} ${url.pathname}` } });
      const bad = await conforms(req, text);
      if (bad) { console.error("stripe-mock rejected", req.url, JSON.stringify(bad)); return json(400, bad); }
      const key = req.headers["idempotency-key"];
      const explicit = key && !key.startsWith("stripe-node-retry");
      if (explicit && db.idem[key]) return json(200, db.idem[key]);
      const out = hit[0](hit[1], body, url.searchParams);
      if (!out) return json(404, { error: { type: "invalid_request_error", message: "No such object" } });
      if (explicit) db.idem[key] = out;
      json(200, out);
    } catch (e) { json(500, { error: { message: String(e) } }); }
  });
  return new Promise((ok) => server.listen(port, "0.0.0.0", () => ok({ db, send, pay, subscribe, port, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) })));
}
