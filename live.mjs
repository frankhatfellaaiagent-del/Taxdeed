// Visits the public site the way anyone would: no sign-in, no account, nothing saved.
import { chromium } from "playwright";
const b = await chromium.launch(), page = await b.newPage({ viewport: { width: 1280, height: 900 } }), problems = [];
page.on("pageerror", (e) => problems.push(String(e))); page.on("console", (m) => m.type() === "error" && problems.push("console: " + m.text()));
page.on("response", (r) => r.status() >= 400 && problems.push(r.status() + " " + r.url().split("?")[0]));
const say = (...a) => console.log("RESULT", ...a), shot = (n) => page.screenshot({ path: n + ".jpg", type: "jpeg", quality: 65 });
await page.goto("https://taxdeed.app/", { waitUntil: "networkidle" }); say("landing", await page.title(), /measured from the lot lines/.test(await page.evaluate(() => document.body.innerText)));
await page.locator(".feat", { hasText: "Land check" }).first().scrollIntoViewIfNeeded(); await shot("live-landing");
const links = await page.evaluate(() => [...new Set([...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")))]); say("landing links", JSON.stringify(links));
await page.goto("https://taxdeed.app/app/", { waitUntil: "networkidle" }); await page.waitForFunction(() => typeof DATA !== "undefined" && DATA.length > 0, null, { timeout: 30000 });
say("app listings", await page.evaluate(() => [DATA.length, DATA.filter((p) => !p.redeemed).length].join(" total, open "))); await shot("live-app");
const rows = await page.evaluate(async () => {
  const seen = {}, picks = DATA.filter((p) => !p.redeemed && (seen[p.county] = (seen[p.county] || 0) + 1) <= 3), out = [];
  const work = async () => { for (let p; (p = picks.shift());) { const r = await lcRun(p); out.push({ c: p.county, n: p.parcel, lot: r.from === "boundary", road: r.access.status, m: r.access.nearest_road_m, flood: r.flood.status, line: r.reasons[2] }); } };
  await Promise.all(Array.from({ length: 5 }, work)); return out; });
const count = (f) => JSON.stringify(rows.reduce((o, r) => ({ ...o, [f(r)]: (o[f(r)] || 0) + 1 }), {}));
say("checked", rows.length, "lot lines", rows.filter((r) => r.lot).length, "roads", count((r) => r.road), "flood", count((r) => r.flood)); say("guessed without lot lines", rows.filter((r) => !r.lot && r.road !== "unknown").length);
for (const k of ["frontage", "verify", "landlocked", "unknown"]) for (const r of rows.filter((x) => x.road === k).slice(0, 3)) say(k, r.c, r.n, "|", r.line);
say("problems after the checks", JSON.stringify([...new Set(problems)].slice(0, 12)));
// Open a listing as a visitor: map, lot lines, buttons, next and back.
const id = await page.evaluate(() => { const p = DATA.find((x) => !x.redeemed && x.county === "Polk"); openParcel(p.id, [p.id], "dashboard"); return p.id; });
await page.waitForFunction(() => document.querySelector("#parcelmap path"), null, { timeout: 30000 }).then(() => say("lot lines drawn"), () => say("NO lot lines drawn")); await page.waitForTimeout(2500); await shot("live-parcel");
say("locked for visitors", await page.locator("#run-landcheck").count() === 0, /Access: /.test(await page.evaluate(() => document.body.innerText)));
await page.evaluate(() => openAuth("signin")); say("sign-in opens", await page.locator("#login-email").isVisible()); await shot("live-signin");
await page.setViewportSize({ width: 390, height: 844 }); await page.goto("https://taxdeed.app/app/", { waitUntil: "networkidle" }); await page.waitForTimeout(1500); await shot("live-phone");
say("all problems", JSON.stringify([...new Set(problems)].slice(0, 20))); await b.close();
