import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createClient } from "@supabase/supabase-js";

export const root = path.resolve(import.meta.dirname, "../..");
const status = JSON.parse(execFileSync("npx", ["supabase", "status", "-o", "json", "--workdir", root], { cwd: import.meta.dirname, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
export const API = status.API_URL;
const ANON = status.ANON_KEY;
// Everything here must be this machine. Refuse to run against anything else.
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(API)) throw new Error("backend tests only run against a local Supabase, got " + API);

const plain = { auth: { persistSession: false, autoRefreshToken: false } };
export const admin = createClient(API, status.SERVICE_ROLE_KEY, plain);
export const anon = () => createClient(API, ANON, plain);
export const FN = API + "/functions/v1/";
export const PASSWORD = "synthetic-Pass-123";
export const APP_PORT = 4173;
export const APP = `http://127.0.0.1:${APP_PORT}/app/`;
let n = 0;
// Pictures for a person to look over; kept with the run.
export const shot = async (target, name) => { const dir = path.join(root, "test-results"); fs.mkdirSync(dir, { recursive: true }); await target.screenshot({ path: path.join(dir, name + ".jpg"), type: "jpeg", quality: 70 }); };
export const newEmail = (who) => `qa-${who}-${Date.now().toString(36)}${n++}@example.test`;
export const call = async (name, body, token, headers = {}) => {
  const res = await fetch(FN + name, { method: "POST", body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}), ...headers } });
  return { status: res.status, body: await res.json().catch(() => null) };
};
export const resetSignupLimit = () => admin.from("signup_attempts").delete().gte("id", 0);
export const signup = async (body) => { await resetSignupLimit(); return call("signup", { password: PASSWORD, ...body }); };

// A brand-new account made the way a customer makes one, signed in.
export async function account(who, extra = {}) {
  const email = extra.email || newEmail(who);
  const made = await signup({ email, name: "QA " + who, ...extra });
  if (made.status !== 200) throw new Error("signup: " + JSON.stringify(made));
  return signIn(email);
}
export async function signIn(email) {
  const sb = anon();
  const { data, error } = await sb.auth.signInWithPassword({ email, password: PASSWORD });
  if (error) throw error;
  const ens = await sb.rpc("ensure_my_profile", { p_name: null });
  if (ens.error) throw new Error(ens.error.message);
  return { sb, email, id: data.user.id, token: data.session.access_token, profile: ens.data[0], team: ens.data[0].team_id };
}
export const profile = async (id) => (await admin.from("profiles").select("*").eq("id", id).single()).data;
export const until = async (what, fn, ms = 15000) => {
  const end = Date.now() + ms; let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await new Promise((r) => setTimeout(r, 150)); }
  throw new Error(`timed out waiting for ${what}; last: ${last instanceof Error ? last.message : JSON.stringify(last)}`);
};

// The real app files and the real public feed, pointed at the local backend and
// with online payments switched on.
export function serveApp() {
  const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg" };
  const swap = (s, a, b) => { if (!a.test(s)) throw new Error("marker missing: " + a); return s.replace(a, b); };
  const server = http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    const landing = !p.startsWith("/app/");                       // the site root, assembled the way pages.yml does it
    const rel = (landing ? p.slice(1) : p.slice(5)) || "index.html";
    const file = landing && rel.startsWith("ds/") ? path.join(root, "dashboard", rel)
      : landing && !rel.startsWith("data/exports/") ? path.join(root, "site", rel)
      : rel.startsWith("data/exports/") ? path.join(root, rel) : path.join(root, "dashboard", rel);
    if (!file.startsWith(root) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    let body = fs.readFileSync(file);
    if (rel === "index.html" && !landing) {
      let s = body.toString();
      s = swap(s, /const SUPABASE_URL\s*=\s*"[^"]*"/, `const SUPABASE_URL = "${API}"`);
      s = swap(s, /const SUPABASE_ANON_KEY\s*=\s*"[^"]*"/, `const SUPABASE_ANON_KEY = "${ANON}"`);
      s = swap(s, /const SYNC_ON = [^;]*;/, "const SYNC_ON = true;");   // the local backend is plain http
      s = swap(s, /const PAYMENTS_LIVE = false;/, "const PAYMENTS_LIVE = true;");
      body = s;
    }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" }); res.end(body);
  });
  return new Promise((ok) => server.listen(APP_PORT, "127.0.0.1", () => ok({ close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) })));
}
// Fail loudly if a page ever tries to reach the live project.
export async function openApp(browser, { query = "", viewport, context } = {}) {
  context ||= await browser.newContext({ viewport: viewport || { width: 1280, height: 900 }, acceptDownloads: true });
  const page = await context.newPage();
  page.problems = [];
  page.on("pageerror", (e) => page.problems.push(e.message));
  page.on("request", (r) => { if (/\.supabase\.co/.test(r.url())) page.problems.push("reached the live project: " + r.url()); });
  await page.goto(APP + query);
  await page.waitForFunction(() => typeof CLOUD !== "undefined" && CLOUD && DATA.length > 0, null, { timeout: 30000 })
    .catch(async (e) => { throw new Error(`the app did not start: ${e.message} ${JSON.stringify(page.problems)} ${(await page.evaluate(() => document.body.innerText)).slice(0, 300)}`); });
  return page;
}
export async function uiSignIn(page, email) {
  await page.evaluate(() => openAuth("signin"));
  await page.fill("#login-email", email); await page.fill("#login-pass", PASSWORD); await page.click("#login-submit");
  await synced(page);
}
export const synced = (page) => page.waitForFunction(() => CLOUD && CLOUD.user && SYNC_READY && !SYNC_ERROR && Object.keys(SYNC_QUEUE.snapshot()).length === 0, null, { timeout: 30000 });
