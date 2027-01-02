// The land check against the real government maps (wetlands, flood, Census roads),
// from a real browser on the real public feed. The sums are covered offline in
// tests/land-access.test.cjs; this proves the map services answer the app.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { account, admin, openApp, serveApp, shot, uiSignIn } from "./helpers.mjs";

let browser, server;
before(async () => { [browser, server] = await Promise.all([chromium.launch(), serveApp()]); });
after(async () => { await browser?.close(); await server?.close(); });

// Outlines of made-up lots at real places: a downtown Orlando block, and the
// middle of Lake Okeechobee, which no road reaches.
const box = (lng, lat, d = 0.0004) => `POLYGON((${[[-d, -d], [d, -d], [d, d], [-d, d], [-d, -d]].map(([x, y]) => `${lng + x} ${lat + y}`).join(", ")}))`;
test("the real maps answer the app", async () => {
  const page = await openApp(browser);
  const look = (p) => page.evaluate((p) => lcRun(p), p);
  const town = await look({ geometry: box(-81.3792, 28.5383) }), lake = await look({ geometry: box(-80.8, 26.95) });
  console.log(JSON.stringify(town.reasons), JSON.stringify(lake.reasons));
  const spots = await page.evaluate(async () => {
    const seen = {}, out = [];
    for (const p of DATA.filter((p) => p.lat != null && (seen[p.county] = (seen[p.county] || 0) + 1) <= 1).slice(0, 12)) { const r = await lcRun(p); out.push([p.county, r.wetland.status, r.flood.status, r.access.by_address === true]); }
    return out;
  });
  console.log(JSON.stringify(spots));
  assert.equal(town.access.status, "frontage"); assert.equal(lake.access.status, "landlocked");
  assert(spots.every((s) => s[3]), "an address-only parcel got a road answer");
  assert(spots.filter((s) => s[2] !== "unknown").length >= 11, "the flood map did not answer");
  assert.deepEqual(page.problems, []);
});

// The wetlands service turns away browsers that call themselves HeadlessChrome,
// which this one honestly does, so ask it directly: same query, the live site's origin.
test("the wetlands map answers the app's query and lets taxdeed.app read it", async () => {
  const page = await openApp(browser), asked = [];
  page.on("request", (r) => { if (/wetlandsmapservice/.test(r.url())) asked.push(r.url()); });
  await page.evaluate((p) => lcRun(p), { geometry: box(-80.8, 26.95) });
  const r = await fetch(asked[0], { headers: { Origin: "https://taxdeed.app" } });
  assert.equal(r.status, 200); assert.match(r.headers.get("access-control-allow-origin"), /^(\*|https:\/\/taxdeed\.app)$/);
  const types = (await r.json()).features.map((f) => f.attributes.WETLAND_TYPE ?? f.attributes["Wetlands.WETLAND_TYPE"]);
  assert(types.includes("Lake"), JSON.stringify(types));
});

test("a subscriber presses Run land check and reads the answer", async () => {
  const u = await account("land"); await admin.from("profiles").update({ plan: "pro" }).eq("id", u.id);
  const page = await openApp(browser); await uiSignIn(page, u.email);
  await page.evaluate(() => { const p = DATA.find((x) => x.lat != null && !x.redeemed && /^\s*[1-9]\d* /.test(x.rawAddr)); openParcel(p.id, [p.id], "dashboard"); });
  await page.click("#run-landcheck");
  await page.waitForFunction(() => /Access: /.test(document.body.innerText), null, { timeout: 60000 });
  const text = await page.evaluate(() => document.body.innerText);
  assert.match(text, /Access: not checked/);
  await page.getByText(/Access: /).first().scrollIntoViewIfNeeded(); await shot(page, "land-check");
  assert.deepEqual(page.problems, []);
});
