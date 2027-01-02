import { after, before, test } from "node:test"; import assert from "node:assert/strict"; import { chromium } from "playwright";
import { account, admin, openApp, serveApp, shot, PASSWORD } from "./helpers.mjs";
let browser, server; before(async () => { [browser, server] = await Promise.all([chromium.launch(), serveApp()]); }); after(async () => { await browser?.close(); await server?.close(); });
const text = (page) => page.evaluate(() => document.body.innerText);
const login = async (page, email) => { await page.evaluate(() => openAuth("signin")); await page.fill("#login-email", email); await page.fill("#login-pass", PASSWORD); await page.click("#login-submit"); await page.waitForFunction(() => CLOUD && CLOUD.user); };
const paid = async (who) => { const u = await account(who); await admin.from("profiles").update({ plan: "pro" }).eq("id", u.id);
  const page = await openApp(browser); page.asked = []; page.on("request", (r) => page.asked.push(r.url())); await login(page, u.email); await page.waitForFunction(() => isPaid(), null, { timeout: 20000 }); return page; };
const box = (lng, lat, d = 0.0004) => `POLYGON((${[[-d, -d], [d, -d], [d, d], [-d, d], [-d, -d]].map(([x, y]) => `${lng + x} ${lat + y}`).join(", ")}))`;

test("every county: answers come from lot lines, and both yes and no happen", async () => {
  const page = await openApp(browser), look = (p) => page.evaluate((p) => lcRun(p), p);
  const town = await look({ geometry: box(-81.3792, 28.5383) }), lake = await look({ geometry: box(-80.8, 26.95) });
  assert.equal(town.access.status, "frontage"); assert.equal(lake.access.status, "landlocked");
  const spots = await page.evaluate(async () => {
    const seen = {}, picks = DATA.filter((p) => !p.redeemed && (seen[p.county] = (seen[p.county] || 0) + 1) <= 5), out = [];
    const work = async () => { for (let p; (p = picks.shift());) { const r = await lcRun(p); out.push({ county: p.county, parcel: p.parcel, lot: r.from === "boundary", road: r.access.status, m: r.access.nearest_road_m }); } };
    await Promise.all(Array.from({ length: 6 }, work)); return out;
  });
  const lots = spots.filter((s) => s.lot), n = (rows, k) => JSON.stringify(rows.reduce((o, s) => ({ ...o, [s[k]]: (o[s[k]] || 0) + 1 }), {}));
  console.log(`RESULT lots ${lots.length}/${spots.length} roads ${n(lots, "road")}`); console.log("RESULT none: " + n(spots.filter((s) => !s.lot), "county"));
  console.log("RESULT landlocked: " + lots.filter((s) => s.road === "landlocked").map((s) => `${s.county} ${s.parcel} ${s.m}m`).join("; "));
  assert(lots.length >= spots.length * 0.8); assert(spots.every((s) => s.lot || s.road === "unknown"));
  assert(lots.filter((s) => s.road !== "unknown").length >= lots.length * 0.95); assert.deepEqual(page.problems, []);
});

test("paid: open a property, see its lot lines, get a road answer", async () => {
  const page = await paid("lots");
  const open = (county, placed) => page.evaluate(([county, placed]) => { const p = DATA.find((x) => !x.redeemed && x.county === county && (x.lat != null) === placed && !x.geometry); openParcel(p.id, [p.id], "dashboard"); return p.id; }, [county, placed]);
  for (const placed of [true, false]) {
    const id = await open("Polk", placed);
    await page.waitForFunction((id) => DATA.find((p) => p.id === id).geometry && document.querySelector("#parcelmap path"), id, { timeout: 30000 }); await page.waitForTimeout(1500);
    for (const b of ["[data-detmap=map]", "#open-full-map"]) assert(await page.locator(b).evaluate((e) => { const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }), b + " is hidden under the map");
    await page.locator("#parcelmap").scrollIntoViewIfNeeded(); await shot(page, placed ? "lots-map" : "lots-map-no-address");
    await page.click("#run-landcheck"); await page.waitForFunction(() => /Access: /.test(document.body.innerText), null, { timeout: 60000 });
    const t = await text(page); assert.match(t, /not a survey/); assert.match(t, /Access: (a mapped road|nearest road|only a private road|no road mapped)/); console.log("RESULT " + t.match(/Access: [^\n]*/)[0]);
    await page.getByText(/Access: /).first().scrollIntoViewIfNeeded(); await shot(page, placed ? "lots-check" : "lots-check-no-address");
    if (placed) { await page.setViewportSize({ width: 390, height: 844 }); await page.getByText(/Access: /).first().scrollIntoViewIfNeeded(); await shot(page, "lots-check-phone"); await page.locator("#parcelmap").scrollIntoViewIfNeeded(); await shot(page, "lots-map-phone"); await page.setViewportSize({ width: 1280, height: 900 }); }
  }
  // A county whose numbers the state map can't match: says so, never guesses.
  await open("Columbia", false).catch(() => open("Columbia", true)); await page.waitForTimeout(3000);
  assert.doesNotMatch(await text(page), /Access: (a mapped|nearest|no road)/);
  // A wrong answer saved by today's live version is replaced when reopened after a reload.
  const old = await page.evaluate(() => { const p = DATA.find((x) => !x.redeemed && x.county === "Volusia" && x.lat != null); localStorage.setItem("tdd_lc_" + p.id, JSON.stringify({ verdict: "clear", from: "centroid", reasons: ["Wetland: none mapped on the parcel", "Flood: not in a mapped FEMA flood zone", "Access: a public road runs along the parcel (~8 m)"], wetland: { status: "none" }, flood: { status: "none" }, access: { status: "frontage" } })); return p.id; });
  await page.reload(); await page.waitForFunction(() => typeof CLOUD !== "undefined" && CLOUD && CLOUD.user && isPaid() && DATA.length > 0, null, { timeout: 30000 });
  await page.evaluate((id) => openParcel(id, [id], "dashboard"), old); await page.waitForTimeout(6000);
  assert.doesNotMatch(await text(page), /a public road runs along/);
  // Typing a note while lot lines arrive keeps the cursor.
  await page.route("**/Florida_Statewide_Cadastral/**", async (r) => { await new Promise((ok) => setTimeout(ok, 1500)); await r.continue(); });
  await page.evaluate(() => { const p = DATA.filter((x) => !x.redeemed && x.county === "Polk" && x.lat != null && !x.geometry)[3]; openParcel(p.id, [p.id], "dashboard"); });
  await page.click("#pos-notes"); await page.keyboard.type("QA typing ", { delay: 250 }); await page.waitForFunction(() => document.querySelector("#parcelmap path"), null, { timeout: 30000 }); await page.keyboard.type("on");
  assert.equal(await page.inputValue("#pos-notes"), "QA typing on");
  assert(!page.asked.some((u) => /overpass/.test(u))); assert.deepEqual(page.problems, []);
});

test("free: the check stays locked, and the landing page matches", async () => {
  const u = await account("lotsfree"), page = await openApp(browser); await login(page, u.email);
  await page.evaluate(() => { const p = DATA.find((p) => !p.redeemed && p.lat != null); openParcel(p.id, [p.id], "dashboard"); }); await page.waitForTimeout(3000);
  const t = await text(page); assert.match(t, /is a paid feature/); assert.doesNotMatch(t, /Access: /); assert.equal(await page.locator("#run-landcheck").count(), 0);
  await page.goto("http://127.0.0.1:4173/"); await page.waitForTimeout(1500); assert.match(await text(page), /measured from the lot lines/);
  await shot(page.locator(".feat", { hasText: "Land check" }).first(), "lots-landing"); assert.deepEqual(page.problems, []);
});
