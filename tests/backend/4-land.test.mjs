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
  assert.equal(town.access.status, "frontage"); assert.equal(lake.access.status, "landlocked");
  // Two listings from each county, the way the feed has them.
  const spots = await page.evaluate(async () => {
    const seen = {}, picks = DATA.filter((p) => (seen[p.county] = (seen[p.county] || 0) + 1) <= 2), out = [];
    const work = async () => { for (let p; (p = picks.shift());) { const r = await lcRun(p); out.push({ county: p.county, parcel: p.parcel, lot: r.from === "boundary", road: r.access.status, flood: r.flood.status }); } };
    await Promise.all(Array.from({ length: 6 }, work)); return out;
  });
  const lots = spots.filter((s) => s.lot);
  console.log(`lot lines for ${lots.length} of ${spots.length}; none for ${spots.filter((s) => !s.lot).map((s) => s.county + " " + s.parcel).join(", ")}`);
  console.log("roads", JSON.stringify(lots.reduce((n, s) => ({ ...n, [s.road]: (n[s.road] || 0) + 1 }), {})));
  assert(lots.length >= spots.length * 0.8, "the state map matched too few listings");
  assert(spots.every((s) => s.lot || s.road === "unknown"), "a road answer without lot lines");
  assert(lots.filter((s) => s.road !== "unknown").length >= lots.length * 0.95, "the road map did not answer");
  assert(lots.filter((s) => s.flood !== "unknown").length >= lots.length * 0.9, "the flood map did not answer");
  assert.deepEqual(page.problems, []);
});

// The wetlands service turns away browsers that call themselves HeadlessChrome,
// which this one honestly does, so ask it directly: same query, the live site's origin.
test("the wetlands map answers the app's query and lets taxdeed.app read it", async () => {
  const page = await openApp(browser), asked = [];
  page.on("request", (r) => { if (/wetlandsmapservice/.test(r.url())) asked.push(r); });
  await page.evaluate((p) => lcRun(p), { geometry: box(-80.8, 26.95) });
  const ask = () => fetch(asked[0].url(), { method: asked[0].method(), body: asked[0].postData(), headers: { Origin: "https://taxdeed.app", "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" } });
  // A public service has busy moments (the app says "couldn't read" then). Still has to answer within a minute.
  let r = await ask(); for (let i = 0; i < 4 && r.status >= 500; i++) { await new Promise((ok) => setTimeout(ok, 15000)); r = await ask(); }
  assert.equal(r.status, 200); assert.match(r.headers.get("access-control-allow-origin"), /^(\*|https:\/\/taxdeed\.app)$/);
  const types = (await r.json()).features.map((f) => f.attributes.WETLAND_TYPE ?? f.attributes["Wetlands.WETLAND_TYPE"]);
  assert(types.includes("Lake"), JSON.stringify(types));
});

test("a subscriber opens a property, sees its lot lines, and gets a road answer", async () => {
  const u = await account("land"); await admin.from("profiles").update({ plan: "pro" }).eq("id", u.id);
  const page = await openApp(browser); await uiSignIn(page, u.email);
  const open = (where) => page.evaluate((where) => { const p = DATA.find((x) => !x.redeemed && x.county === "Polk" && (x.lat != null) === where && !x.geometry); openParcel(p.id, [p.id], "dashboard"); return p.id; }, where);
  for (const placed of [true, false]) {                    // one with a street address, one the map could not place before
    const id = await open(placed);
    await page.waitForFunction((id) => DATA.find((p) => p.id === id).geometry && document.querySelector("#parcelmap path"), id, { timeout: 30000 });
    await page.waitForTimeout(1500); await shot(page, placed ? "lot-lines" : "lot-lines-no-address");
    for (const b of ["[data-detmap=map]", "#open-full-map"]) assert(await page.locator(b).evaluate((e) => { const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }), b + " is hidden under the map");
    await page.click("#run-landcheck");
    await page.waitForFunction(() => /Access: /.test(document.body.innerText), null, { timeout: 60000 });
    const text = await page.evaluate(() => document.body.innerText);
    assert.match(text, /not a survey/); assert.doesNotMatch(text, /Access: (not checked|couldn.t read)/);
    await page.getByText(/Access: /).first().scrollIntoViewIfNeeded(); await shot(page, placed ? "land-check" : "land-check-no-address");
  }
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => [...document.querySelectorAll("#scr-detail a, #scr-detail button, #scr-detail h3")].filter((e) => e.offsetParent && e.getBoundingClientRect().right > innerWidth).length), 0, "something runs off a phone screen");
  await shot(page, "property-phone"); await page.setViewportSize({ width: 1280, height: 900 });
  // Lot lines turning up while someone types must not take the cursor away.
  await page.route("**/Florida_Statewide_Cadastral/**", async (r) => { await new Promise((ok) => setTimeout(ok, 1500)); await r.continue(); });
  await page.evaluate(() => { const p = DATA.filter((x) => !x.redeemed && x.county === "Polk" && x.lat != null && !x.geometry)[0]; openParcel(p.id, [p.id], "dashboard"); });
  await page.click("#pos-notes"); await page.keyboard.type("QA typing ", { delay: 250 });
  await page.waitForFunction(() => document.querySelector("#parcelmap path"), null, { timeout: 30000 }); await page.keyboard.type("on");
  assert.equal(await page.inputValue("#pos-notes"), "QA typing on");
  assert.deepEqual(page.problems, []);
});
