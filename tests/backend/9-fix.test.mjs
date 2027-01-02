import { after, before, test } from "node:test"; import assert from "node:assert/strict"; import { chromium } from "playwright";
import { account, admin, openApp, serveApp, shot, PASSWORD } from "./helpers.mjs";
let browser, server; before(async () => { [browser, server] = await Promise.all([chromium.launch(), serveApp()]); }); after(async () => { await browser?.close(); await server?.close(); });
const text = (page) => page.evaluate(() => document.body.innerText);
const login = async (page, email) => { await page.evaluate(() => openAuth("signin")); await page.fill("#login-email", email); await page.fill("#login-pass", PASSWORD); await page.click("#login-submit"); await page.waitForFunction(() => CLOUD && CLOUD.user); };
test("paid: the land check says road access is not checked, and asks no road map", async () => {
  const u = await account("fix"); await admin.from("profiles").update({ plan: "pro" }).eq("id", u.id);
  const page = await openApp(browser), roads = []; page.on("request", (r) => { if (/overpass/.test(r.url())) roads.push(r.url()); });
  await login(page, u.email); await page.waitForFunction(() => isPaid(), null, { timeout: 20000 });
  const ids = await page.evaluate(() => { const s = {}; return DATA.filter((p) => !p.redeemed && p.lat != null && !s[p.county] && (s[p.county] = 1)).slice(0, 5).map((p) => p.id); });
  for (const [i, id] of ids.entries()) {
    await page.evaluate((id) => openParcel(id, [id], "dashboard"), id);
    assert.doesNotMatch(await text(page), /landlocked|road maps/i);
    await page.click("#run-landcheck"); await page.waitForFunction(() => /Access: not checked/.test(document.body.innerText), null, { timeout: 60000 });
    const t = await text(page); assert.match(t, /Flood: /); assert.doesNotMatch(t, /Access: (a public|no public|nearest)|landlocked|road maps/);
    if (!i) { await page.getByText(/Access: not checked/).first().scrollIntoViewIfNeeded(); await shot(page, "fix-land-check"); await page.setViewportSize({ width: 390, height: 844 }); await page.getByText(/Access: not checked/).first().scrollIntoViewIfNeeded(); await shot(page, "fix-land-check-phone"); await page.setViewportSize({ width: 1280, height: 900 }); }
  }
  assert.deepEqual(roads, []);
  // A result saved by today's live version is corrected when reopened after a reload.
  await page.evaluate((id) => localStorage.setItem("tdd_lc_" + id, JSON.stringify({ verdict: "avoid", from: "centroid", reasons: ["Wetland: none mapped on the parcel", "Flood: not in a mapped FEMA flood zone", "Access: no public road on the parcel — likely landlocked"], wetland: { status: "none" }, flood: { status: "none" }, access: { status: "landlocked" } })), ids[0]);
  await page.reload(); await page.waitForFunction(() => typeof CLOUD !== "undefined" && CLOUD && CLOUD.user && isPaid() && DATA.length > 0, null, { timeout: 30000 });
  await page.evaluate((id) => openParcel(id, [id], "dashboard"), ids[0]);
  const t = await text(page); assert.match(t, /No wetland or flood flags found/); assert.match(t, /Access: not checked/); assert.doesNotMatch(t, /landlocked|Likely a pass/);
  assert.deepEqual(page.problems, []);
});
test("free: the locked land check and the landing page don't offer road access", async () => {
  const u = await account("fixfree"), page = await openApp(browser); await login(page, u.email);
  await page.evaluate(() => { const p = DATA.find((p) => !p.redeemed && p.lat != null); openParcel(p.id, [p.id], "dashboard"); });
  assert.match(await text(page), /is it wet or in a FEMA flood zone/); assert.doesNotMatch(await text(page), /landlocked/);
  await page.goto("http://127.0.0.1:4173/"); await page.waitForTimeout(1500); const t = await text(page);
  assert.match(t, /Wetlands and flood zone/); assert.doesNotMatch(t, /landlocked|road access|road maps|flood, access/i);
  await shot(page.locator(".feat", { hasText: "Land check" }).first(), "fix-landing"); assert.deepEqual(page.problems, []);
});
