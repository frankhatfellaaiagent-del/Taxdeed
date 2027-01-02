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

test("the real road map answers the app, and finds a road by nearly every street address", async () => {
  const page = await openApp(browser);
  const got = await page.evaluate(async () => {
    const seen = {}, picks = DATA.filter((p) => p.lat != null && /^\s*[1-9]\d* /.test(p.rawAddr) && (seen[p.county] = (seen[p.county] || 0) + 1) <= 2).slice(0, 24), out = [];
    for (const p of picks) { const r = await lcRun(p); out.push({ county: p.county, road: r.access.status, metres: r.access.nearest_road_m, wet: r.wetland.status, flood: r.flood.status }); }
    return out;
  });
  console.log(got.map((r) => JSON.stringify(r)).join("\n"));
  assert(got.length >= 12, "too few addresses to judge by");
  assert(got.every((r) => r.road !== "unknown"), "the road map did not answer");
  assert(got.filter((r) => r.road === "landlocked").length <= got.length * 0.1, "street addresses read as landlocked");
  assert.deepEqual(page.problems, []);
});

test("a subscriber presses Run land check and reads the answer", async () => {
  const u = await account("land"); await admin.from("profiles").update({ plan: "pro" }).eq("id", u.id);
  const page = await openApp(browser); await uiSignIn(page, u.email);
  await page.evaluate(() => { const p = DATA.find((x) => x.lat != null && !x.redeemed && /^\s*[1-9]\d* /.test(x.rawAddr)); openParcel(p.id, [p.id], "dashboard"); });
  await page.click("#run-landcheck");
  await page.waitForFunction(() => /Access: /.test(document.body.innerText), null, { timeout: 60000 });
  const text = await page.evaluate(() => document.body.innerText);
  assert.doesNotMatch(text, /couldn.t read the road map/);
  await page.getByText(/Access: /).first().scrollIntoViewIfNeeded(); await shot(page, "land-check");
  assert.deepEqual(page.problems, []);
});
