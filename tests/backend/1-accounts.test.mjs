// T-01 (who can read and write what), T-05 (codes, free month, expiry) against
// the real local database, auth server and signup function.
import { test } from "node:test";
import assert from "node:assert/strict";
import { account, admin, anon, call, newEmail, PASSWORD, profile, resetSignupLimit, signIn, signup } from "./helpers.mjs";

test("T-01 accounts and teams are sealed off from each other", async (t) => {
  const A = await account("a"), B = await account("b"), C = await account("c");
  await admin.from("profiles").update({ team_id: A.team }).eq("id", C.id);   // C joins A's team
  for (const x of [A, B]) {
    assert.ifError((await x.sb.from("user_state").insert({ user_id: x.id, key: "interest", data: { note: "PRIVATE " + x.id } })).error);
    assert.ifError((await x.sb.from("team_state").insert({ team_id: x.team, key: "lists", data: { lists: [{ name: "SHARED " + x.team }] } })).error);
  }
  await t.test("B sees none of A's rows, by id or by listing everything", async () => {
    for (const [table, column, value] of [["user_state", "user_id", A.id], ["team_state", "team_id", A.team], ["profiles", "id", A.id], ["teams", "id", A.team]]) {
      const { data, error } = await B.sb.from(table).select("*").eq(column, value);
      assert.ifError(error); assert.deepEqual(data, [], table);
      const all = await B.sb.from(table).select("*");
      assert(all.data.every((r) => r[column] !== value), table);
    }
  });
  await t.test("B cannot change, add or delete A's rows", async () => {
    await B.sb.from("user_state").update({ data: { note: "HACKED" } }).eq("user_id", A.id);
    await B.sb.from("user_state").delete().eq("user_id", A.id);
    await B.sb.from("team_state").update({ data: { lists: [] } }).eq("team_id", A.team);
    assert((await B.sb.from("user_state").insert({ user_id: A.id, key: "prefs", data: {} })).error);
    assert((await B.sb.from("team_state").insert({ team_id: A.team, key: "buybox", data: {} })).error);
    assert((await B.sb.from("team_state").update({ team_id: A.team }).eq("team_id", B.team)).error);
    assert((await B.sb.from("team_state").delete().eq("team_id", A.team)).error);
    const mine = await A.sb.from("user_state").select("data").eq("key", "interest").single();
    assert.equal(mine.data.data.note, "PRIVATE " + A.id);
    const team = await A.sb.from("team_state").select("data").eq("key", "lists").single();
    assert.equal(team.data.data.lists[0].name, "SHARED " + A.team);
  });
  await t.test("a teammate sees the shared row but not the private one", async () => {
    assert.equal((await C.sb.from("team_state").select("data").eq("team_id", A.team)).data.length, 1);
    assert.equal((await C.sb.from("user_state").select("data").eq("user_id", A.id)).data.length, 0);
  });
  await t.test("nobody can give themselves paid access, admin or another team", async () => {
    for (const patch of [{ plan: "pro" }, { is_admin: true }, { team_id: A.team }, { stripe_customer: "cus_x" }])
      assert((await B.sb.from("profiles").update(patch).eq("id", B.id)).error, JSON.stringify(patch));
    for (const [fn, args] of [
      ["set_plan_by_user", { p_user: B.id, p_plan: "pro", p_customer: null }],
      ["set_plan_by_email", { p_email: B.email, p_plan: "pro", p_customer: null }],
      ["set_plan_by_customer", { p_customer: "x", p_plan: "pro" }],
      ["link_stripe_customer", { p_user: B.id, p_customer: "cus_x" }],
      ["apply_stripe_subscription", { p_customer: "cus_x", p_user: B.id, p_email: null, p_subscription: "s", p_status: "active", p_interval: "month", p_period_end: null, p_cancel_at_end: false, p_entitled: true, p_as_of: new Date().toISOString() }],
    ]) assert((await B.sb.rpc(fn, args)).error, fn);
    const meta = await B.sb.auth.updateUser({ data: { trial_days: 365 } });   // users may edit user_metadata, never app_metadata
    assert.ifError(meta.error);
    await B.sb.rpc("ensure_my_profile", { p_name: null });
    const p = await profile(B.id);
    assert.deepEqual([p.plan, p.is_admin, p.team_id, p.stripe_customer], ["free", false, B.team, null]);
  });
  await t.test("signed-out visitors and signed-in users cannot read the operator tables", async () => {
    for (const table of ["pending_entitlements", "signup_attempts", "trial_codes", "analysis_usage"])
      for (const sb of [anon(), B.sb]) assert((await sb.from(table).select("*")).error, table);
    for (const table of ["profiles", "teams", "user_state", "team_state"]) {
      const r = await anon().from(table).select("*");
      assert(r.error || r.data.length === 0, table);
    }
  });
});

test("T-05 the FEEDBACK code gives exactly one 30-day month, and it ends", async () => {
  const email = newEmail("trial");
  const made = await signup({ email, code: "feedback" });
  assert.deepEqual([made.status, made.body.trial_days], [200, 30]);
  const u = await signIn(email);
  assert.equal(u.profile.plan, "pro");
  const days = (Date.parse(u.profile.plan_expires_at) - Date.now()) / 864e5;
  assert(Math.abs(days - 30) < 0.01, "expires in " + days);
  // Signing in again never extends it; signing up again with the code is refused.
  assert.equal((await signIn(email)).profile.plan_expires_at, u.profile.plan_expires_at);
  const again = await signup({ email, code: "FEEDBACK" });
  assert.deepEqual([again.status, again.body.error], [409, "exists"]);
  assert.equal((await profile(u.id)).plan_expires_at, u.profile.plan_expires_at);
  // The month runs out.
  await admin.from("profiles").update({ plan_expires_at: new Date(Date.now() - 1000).toISOString() }).eq("id", u.id);
  const later = await signIn(email);
  assert.equal(later.profile.plan, "free");
  assert.equal((await signIn(email)).profile.plan, "free");
});

test("T-05 wrong, retired and missing codes", async () => {
  const email = newEmail("code");
  const bad = await signup({ email, code: "NOPE" });
  assert.deepEqual([bad.status, bad.body.error], [400, "invalid_code"]);
  await admin.from("trial_codes").insert({ code: "RETIRED", days: 30, active: false });
  assert.equal((await signup({ email, code: "RETIRED" })).status, 400);
  assert.equal((await signup({ email })).status, 200);          // the refusals made no account
  const u = await signIn(email);
  assert.deepEqual([u.profile.plan, u.profile.plan_expires_at], ["free", null]);
});

test("signup refuses weak input and slows down floods", async () => {
  assert.equal((await signup({ email: "not-an-email" })).status, 400);
  assert.equal((await call("signup", { email: newEmail("w"), password: "short" })).status, 400);
  await resetSignupLimit();
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push((await call("signup", { email: newEmail("flood"), password: PASSWORD })).status);
  assert.equal(codes.filter((c) => c === 200).length, 10); assert.equal(codes.at(-1), 429);
  await resetSignupLimit();
});

test("the server, not the caller, sets revisions and timestamps", async () => {
  const A = await account("rev");
  const one = await A.sb.from("user_state").insert({ user_id: A.id, key: "prefs", data: { v: 1 }, rev: 99, updated_at: "2099-01-01T00:00:00Z" }).select().single();
  assert.equal(one.data.rev, 1); assert(Date.parse(one.data.updated_at) < Date.now() + 60000);
  const two = await A.sb.from("user_state").upsert({ user_id: A.id, key: "prefs", data: { v: 2 }, updated_at: "2000-01-01T00:00:00Z" }).select().single();   // how the app version live today saves
  assert.equal(two.data.rev, 2); assert(Date.parse(two.data.updated_at) > Date.parse(one.data.updated_at));
  const stale = await A.sb.from("user_state").update({ data: { v: 3 } }).eq("user_id", A.id).eq("key", "prefs").eq("rev", 1).select();
  assert.deepEqual(stale.data, []);
});
