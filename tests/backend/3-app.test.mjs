// The real app in a real browser, on the local backend: T-01 to T-06 as a person
// would do them, and subscribe -> use -> cancel from the buttons.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { chromium } from "playwright";
import { account, admin, APP, FN, newEmail, openApp, PASSWORD, profile, serveApp, shot, synced, uiSignIn, until } from "./helpers.mjs";
import { startFakeStripe } from "./fake-stripe.mjs";

let browser, server, stripe;
before(async () => { [browser, server, stripe] = await Promise.all([chromium.launch(), serveApp(), startFakeStripe({ webhookUrl: FN + "stripe-webhook" })]); });
after(async () => { await browser?.close(); await server?.close(); await stripe?.close(); });
const paid = (u) => admin.from("profiles").update({ plan: "pro" }).eq("id", u.id);
const row = async (table, column, id, key) => (await admin.from(table).select("*").eq(column, id).eq("key", key).maybeSingle()).data;
const clean = (page) => assert.deepEqual(page.problems, []);
const note = (page, text) => page.evaluate((t) => { const p = DATA.find((x) => !x.redeemed); setInt(p.id, { notes: t }, p); return p.id; }, text);

test("subscribe, use it, cancel: all from the buttons", async () => {
  const email = newEmail("buyer");
  const page = await openApp(browser, { query: "?signup=1&plan=monthly" });
  await page.fill("#login-name", "QA Buyer"); await page.fill("#login-email", email); await page.fill("#login-pass", PASSWORD);
  await page.click("#login-submit");
  await page.waitForSelector("#co-go"); await shot(page, "checkout-step");
  await page.click("#co-go");
  await page.waitForURL(/\/pay\//);
  assert.equal(await page.textContent("#amount"), "29700");
  await page.click("#pay");
  await page.waitForURL(/127\.0\.0\.1:4173\/app/);
  await page.waitForFunction(() => typeof isPaid === "function" && CLOUD && CLOUD.user && isPaid(), null, { timeout: 30000 });
  await synced(page);
  await page.evaluate(() => go("settings"));
  await page.waitForFunction(() => /\$297\/mo, renews/.test(document.querySelector("#sub-detail")?.textContent || ""));
  await shot(page, "settings-subscribed");
  await page.setViewportSize({ width: 390, height: 844 }); await page.locator("#sub-detail").scrollIntoViewIfNeeded(); await shot(page, "settings-subscribed-phone"); await page.setViewportSize({ width: 1280, height: 900 });
  await page.click("#sub-manage");
  await page.waitForURL(/\/portal\//);
  await page.click("#cancel");
  await page.waitForURL(/127\.0\.0\.1:4173\/app/);
  await page.waitForFunction(() => /Cancelled\. You keep full access until/.test(document.querySelector("#sub-detail")?.textContent || ""), null, { timeout: 30000 });
  assert.equal(await page.evaluate(() => isPaid()), true);
  await shot(page, "settings-cancelled");
  const sub = Object.values(stripe.db.subs).at(-1); sub.status = "canceled"; await stripe.send("customer.subscription.deleted", sub);
  await page.reload(); await page.waitForFunction(() => typeof CLOUD !== "undefined" && CLOUD && CLOUD.user && DATA.length > 0);
  await synced(page);
  assert.equal(await page.evaluate(() => isPaid()), false);
  await page.evaluate(() => go("settings")); await shot(page, "settings-after-it-ended");
  await page.evaluate(() => openUpgrade()); await page.waitForTimeout(400); await shot(page, "upgrade-window");
  await page.setViewportSize({ width: 390, height: 844 }); await shot(page, "upgrade-window-phone");
  clean(page);
});

test("the pricing page says what checkout charges, and its saving adds up", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } }), page = await context.newPage();
  await page.goto("http://127.0.0.1:4173/"); await page.waitForFunction(() => /\d/.test(document.querySelector("#st-upcoming").textContent));
  const text = await page.innerText("#pricing"), monthly = 29700 / 100, yearly = 99700 / 100;
  assert.match(text, new RegExp(`\\$${monthly}\\s*/mo`)); assert.match(text, new RegExp(`\\$${yearly}\\s*/yr`));
  const saving = "$" + (monthly * 12 - yearly).toLocaleString("en-US");
  assert(text.includes(saving), saving); assert.doesNotMatch(text, /months free/i);
  await shot(page.locator("#pricing"), "pricing-desktop");
  await page.setViewportSize({ width: 390, height: 844 }); await shot(page.locator("#pricing"), "pricing-phone");
  const spill = await page.evaluate(() => [...document.querySelectorAll("#pricing *")].filter((e) => e.getBoundingClientRect().right > innerWidth + 1).length);
  assert.equal(spill, 0, "something runs off the edge of a phone screen");
  for (const plan of ["monthly", "yearly"]) assert.equal(await page.locator(`#pricing a[href$="plan=${plan}"]`).count(), 1);
  await context.close();
});

test("backing out of checkout leaves a working free account", async () => {
  const u = await account("backout"), page = await openApp(browser);
  await uiSignIn(page, u.email);
  await page.evaluate(() => startCheckout("yearly")); await page.waitForURL(/\/pay\//);
  assert.equal(await page.textContent("#amount"), "99700");
  await page.click("#back"); await page.waitForURL(/127\.0\.0\.1:4173\/app/);
  await page.waitForFunction(() => typeof CLOUD !== "undefined" && CLOUD && CLOUD.user && DATA.length > 0); await synced(page);
  assert.equal(await page.evaluate(() => isPaid()), false);
  clean(page);
});

test("T-01 two people sharing one browser never see or save each other's work", async () => {
  const A = await account("browser-a"), B = await account("browser-b");
  const page = await openApp(browser);
  await uiSignIn(page, A.email);
  await note(page, "QA-A-PRIVATE");
  await page.evaluate(() => CLOUD.sb.auth.signOut());                     // straight away, before the save lands
  await page.waitForFunction(() => !CLOUD.user);
  await uiSignIn(page, B.email);
  await page.evaluate(() => go("lists"));
  assert.doesNotMatch(await page.evaluate(() => document.body.innerText + JSON.stringify(interest)), /QA-A-PRIVATE/);
  await note(page, "QA-B-PRIVATE"); await synced(page);
  assert.doesNotMatch(JSON.stringify(await row("user_state", "user_id", B.id, "interest")), /QA-A-PRIVATE/);
  await page.evaluate(() => CLOUD.sb.auth.signOut()); await page.waitForFunction(() => !CLOUD.user);
  await uiSignIn(page, A.email);                                          // A's unsaved note was kept for A
  const a = JSON.stringify(await row("user_state", "user_id", A.id, "interest"));
  assert.match(a, /QA-A-PRIVATE/); assert.doesNotMatch(a, /QA-B-PRIVATE/);
  clean(page);
});

test("T-02 a dropped connection says so, keeps the work, and a retry saves it", async () => {
  const u = await account("offline"); await paid(u);
  const page = await openApp(browser); await uiSignIn(page, u.email);
  await page.route("**/rest/v1/**", (r) => r.abort());
  await note(page, "QA-OFFLINE");
  await page.waitForFunction(() => SYNC_ERROR === true && SAVE_STATE === "error");
  assert.doesNotMatch(JSON.stringify(await row("user_state", "user_id", u.id, "interest")), /QA-OFFLINE/);
  await page.unroute("**/rest/v1/**");
  await page.evaluate(() => go("settings")); await page.click("#sync-retry"); await synced(page);
  assert.match(JSON.stringify(await row("user_state", "user_id", u.id, "interest")), /QA-OFFLINE/);
  clean(page);
});

test("T-02 an expired session renews itself; a revoked one signs out without losing work", async () => {
  const u = await account("expiry"), page = await openApp(browser);
  await uiSignIn(page, u.email);
  const expire = () => page.evaluate(() => {
    const k = Object.keys(localStorage).find((x) => /^sb-.*-auth-token$/.test(x)), s = JSON.parse(localStorage.getItem(k));
    s.expires_at = Math.floor(Date.now() / 1000) - 60; s.expires_in = 0; localStorage.setItem(k, JSON.stringify(s)); return s.access_token;
  });
  const before = await expire();
  await page.reload(); await page.waitForFunction(() => typeof CLOUD !== "undefined" && CLOUD && CLOUD.user && DATA.length > 0); await synced(page);
  assert.notEqual(await page.evaluate(async () => (await CLOUD.sb.auth.getSession()).data.session.access_token), before);
  await note(page, "QA-AFTER-RENEWAL"); await synced(page);
  await page.route("**/rest/v1/**", (r) => r.abort());
  await note(page, "QA-BEFORE-REVOKE"); await page.waitForFunction(() => SYNC_ERROR === true);
  await u.sb.auth.signOut({ scope: "global" });
  await expire(); await page.unroute("**/rest/v1/**"); await page.reload();
  await page.waitForFunction(() => typeof CLOUD !== "undefined" && CLOUD && !CLOUD.user && DATA.length > 0, null, { timeout: 30000 });
  await uiSignIn(page, u.email);
  assert.match(JSON.stringify(await row("user_state", "user_id", u.id, "interest")), /QA-BEFORE-REVOKE/);
  clean(page);
});

test("T-03 teammates saving at the same moment both keep their work", async () => {
  const A = await account("mate-a"), B = await account("mate-b");
  await admin.from("profiles").update({ team_id: A.team, plan: "pro" }).in("id", [A.id, B.id]);
  const [pa, pb] = await Promise.all([openApp(browser), openApp(browser)]);
  await uiSignIn(pa, A.email); await uiSignIn(pb, B.email);
  const ROUNDS = 12;
  for (let i = 0; i < ROUNDS; i++) {
    const save = (page, who) => page.evaluate(([who, i]) => {
      team.lists.push({ name: `${who} ${i}`, desc: "" }); team.membership[`parcel-${who}-${i}`] = `${who} ${i}`; saveTeam();
      buybox = { ...buybox, county_caps: { ...(buybox.county_caps || {}), [`${who}${i}`]: { max_bid: i + 1 } } }; saveBuybox();
      return SYNC_QUEUE.flush();
    }, [who, i]);
    await Promise.all([save(pa, "ann"), save(pb, "ben")]);
  }
  await synced(pa); await synced(pb);
  const shared = (await row("team_state", "team_id", A.team, "lists")).data, caps = (await row("team_state", "team_id", A.team, "buybox")).data.county_caps;
  for (const who of ["ann", "ben"]) for (let i = 0; i < ROUNDS; i++) {
    assert(shared.lists.some((l) => l.name === `${who} ${i}`), `lost list ${who} ${i}`);
    assert.equal(shared.membership[`parcel-${who}-${i}`], `${who} ${i}`); assert.equal(caps[`${who}${i}`].max_bid, i + 1);
  }
  // Both screens end up showing everything, and a fresh load agrees.
  for (const p of [pa, pb]) await p.waitForFunction((n) => team.lists.filter((l) => /^(ann|ben) /.test(l.name)).length === n, ROUNDS * 2, { timeout: 20000 });
  // Same field, both change it: one of the two values wins whole, nothing else moves.
  const cap = (page, v) => page.evaluate((v) => { buybox = { ...buybox, max_opening_bid: v }; saveBuybox(); return SYNC_QUEUE.flush(); }, v);
  await Promise.all([cap(pa, 111), cap(pb, 222)]);
  const end = (await row("team_state", "team_id", A.team, "buybox")).data;
  assert([111, 222].includes(end.max_opening_bid)); assert.equal(Object.keys(end.county_caps).length, Object.keys(caps).length);
  clean(pa); clean(pb);
});

test("T-03 one person on a laptop and a phone keeps both sets of notes", async () => {
  const u = await account("two-devices"), [laptop, phone] = await Promise.all([openApp(browser), openApp(browser, { viewport: { width: 390, height: 844 } })]);
  await uiSignIn(laptop, u.email); await uiSignIn(phone, u.email);
  const save = (page, k) => page.evaluate((k) => { for (let i = 0; i < 5; i++) { const p = DATA[k * 10 + i]; setInt(p.id, { notes: `dev${k}-${i}` }, p); } return SYNC_QUEUE.flush(); }, k);
  await Promise.all([save(laptop, 1), save(phone, 2)]); await synced(laptop); await synced(phone);
  const saved = JSON.stringify(await row("user_state", "user_id", u.id, "interest"));
  for (const k of [1, 2]) for (let i = 0; i < 5; i++) assert.match(saved, new RegExp(`dev${k}-${i}`));
  clean(laptop); clean(phone);
});

test("T-04 work from before sign-in is only imported when the person confirms it is theirs", async () => {
  const u = await account("legacy"), page = await openApp(browser);
  await note(page, "QA-GUEST-NOTE");
  await uiSignIn(page, u.email);
  assert.doesNotMatch(JSON.stringify(await row("user_state", "user_id", u.id, "interest")), /QA-GUEST-NOTE/);
  const run = (ok) => page.evaluate((ok) => importBrowserWork("guest", ok, AUTH_EPOCH, CLOUD.user.id), ok);
  assert.equal(await run(false), false); await synced(page);
  assert.doesNotMatch(JSON.stringify(await row("user_state", "user_id", u.id, "interest")), /QA-GUEST-NOTE/);
  assert.equal(await run(true), true); await synced(page);
  await until("import", async () => /QA-GUEST-NOTE/.test(JSON.stringify(await row("user_state", "user_id", u.id, "interest"))));
  clean(page);
});

test("T-05 the free-month link works from the screen, and its end is shown", async () => {
  const email = newEmail("link"), page = await openApp(browser, { query: "?signup=1&code=FEEDBACK" });
  assert.equal(await page.inputValue("#login-code"), "FEEDBACK");
  await page.fill("#login-email", email); await page.fill("#login-pass", PASSWORD); await page.click("#login-submit"); await synced(page);
  assert.equal(await page.evaluate(() => onTrial()), true);
  await page.evaluate(() => go("settings")); assert.match(await page.textContent("#scr-settings"), /30 days left/);
  await admin.from("profiles").update({ plan_expires_at: new Date(Date.now() - 1000).toISOString() }).eq("email", email);
  await page.reload(); await page.waitForFunction(() => typeof CLOUD !== "undefined" && CLOUD && CLOUD.user && DATA.length > 0); await synced(page);
  await page.evaluate(() => go("settings")); assert.match(await page.textContent("#scr-settings"), /Your free month ended/);
  assert.equal(await page.evaluate(() => isPaid()), false);
  clean(page);
});

test("T-06 find a property, save it, note it, come back to it, export it", async () => {
  const u = await account("research"); await paid(u);
  const page = await openApp(browser); await uiSignIn(page, u.email);
  const p = await page.evaluate(() => { const c = DATA.find((x) => !x.redeemed && x.rawAddr && x.bid && saleDay(x) >= etToday()) || DATA.find((x) => x.rawAddr); S.counties = [c.county]; go("dashboard"); return { id: c.id, parcel: c.parcel, county: c.county, bid: c.bid, shown: filteredRows().every((r) => r.county === c.county) }; });
  assert(p.shown, "county filter");
  await page.evaluate(() => { go("lists"); openNewListModal(); }); await page.fill("#nl-name", "QA shortlist"); await page.click("#nl-create");
  await page.evaluate((id) => openParcel(id, [id], "dashboard"), p.id);
  await page.selectOption("#pos-list", "p:QA shortlist"); await page.fill("#pos-notes", "QA drive by on Friday"); await synced(page);
  await page.reload(); await page.waitForFunction(() => typeof CLOUD !== "undefined" && CLOUD && CLOUD.user && DATA.length > 0); await synced(page);
  await page.evaluate(() => openList("QA shortlist", false)); await page.waitForSelector("#ld-csv");
  const [file] = await Promise.all([page.waitForEvent("download"), page.click("#ld-csv")]);
  const csv = fs.readFileSync(await file.path(), "utf8").replace(/^\ufeff/, "").trim().split("\r\n");
  assert.equal(csv.length, 2);
  for (const want of [p.parcel, String(p.bid), "QA shortlist", "QA drive by on Friday"]) assert(csv[1].includes(want), want);
  clean(page);
});
