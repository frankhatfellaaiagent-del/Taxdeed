-- Subscribe, manage and cancel.
--
-- The billing function opens Stripe Checkout / the Stripe customer portal for the
-- signed-in account; the webhook re-reads the subscription from Stripe and calls
-- apply_stripe_subscription(), the only thing that turns paid access on or off.

alter table public.profiles
  add column if not exists stripe_subscription text,
  add column if not exists billing_status text,                 -- Stripe's own status word
  add column if not exists billing_interval text,               -- 'month' | 'year'
  add column if not exists billing_period_end timestamptz,      -- renews (or ends) on
  add column if not exists billing_cancel_at_end boolean not null default false,
  add column if not exists billing_entitled boolean not null default false, -- Pro came from Stripe
  add column if not exists billing_synced_at timestamptz;

drop index if exists public.profiles_stripe_customer_idx;
create unique index if not exists profiles_stripe_customer_key
  on public.profiles (stripe_customer) where stripe_customer is not null;

-- Remember which Stripe customer an account is, before its first checkout.
-- Returns the customer id on file (the existing one wins).
create or replace function public.link_stripe_customer(p_user uuid, p_customer text)
returns text language plpgsql security definer set search_path = public as $$
declare v text;
begin
  update public.profiles set stripe_customer = p_customer
   where id = p_user and stripe_customer is null;
  select stripe_customer into v from public.profiles where id = p_user;
  return v;
end $$;

-- Apply what Stripe says about a customer's subscription right now.
--   p_entitled  Stripe status means "has access"
--   p_as_of     when the caller read Stripe; an older read never beats a newer one
-- Returns applied | stale | parked | ignored.
create or replace function public.apply_stripe_subscription(
  p_customer text, p_user uuid, p_email text, p_subscription text, p_status text,
  p_interval text, p_period_end timestamptz, p_cancel_at_end boolean,
  p_entitled boolean, p_as_of timestamptz)
returns text language plpgsql security definer set search_path = public as $$
declare
  v public.profiles%rowtype;
  v_email text := nullif(lower(btrim(p_email)), '');
begin
  if nullif(btrim(p_customer), '') is null then raise exception 'customer required'; end if;

  -- The account already linked to this customer, else the account that started
  -- checkout, else the account whose login is the email that paid.
  select * into v from public.profiles where stripe_customer = p_customer for update;
  if not found and p_user is not null then
    select * into v from public.profiles where id = p_user for update;
  end if;
  if v.id is null and v_email is not null then
    select p.* into v from public.profiles p join auth.users u on u.id = p.id
     where lower(u.email) = v_email limit 1 for update of p;
  end if;

  if v.id is null then
    -- Paid before creating an account: hold it for that email.
    if p_entitled and v_email is not null then
      insert into public.pending_entitlements (email, plan, stripe_customer)
      values (v_email, 'pro', p_customer)
      on conflict (email) do update
         set plan = 'pro', stripe_customer = excluded.stripe_customer, created_at = now();
      return 'parked';
    end if;
    delete from public.pending_entitlements where stripe_customer = p_customer;
    return 'ignored';
  end if;

  -- A second customer record must not knock out the one that is paying.
  if v.stripe_customer is distinct from p_customer and v.billing_entitled and not p_entitled then
    return 'ignored';
  end if;
  if v.stripe_customer is not distinct from p_customer and v.billing_synced_at > p_as_of then
    return 'stale';
  end if;

  update public.profiles set
    stripe_customer       = p_customer,
    stripe_subscription   = p_subscription,
    billing_status        = p_status,
    billing_interval      = p_interval,
    billing_period_end    = p_period_end,
    billing_cancel_at_end = coalesce(p_cancel_at_end, false),
    billing_synced_at     = p_as_of,
    billing_entitled      = p_entitled,
    -- Losing a subscription only removes access a subscription gave. A failed
    -- first payment must not end someone's free month, or a comp account.
    plan            = case when p_entitled then 'pro' when v.billing_entitled then 'free' else v.plan end,
    plan_expires_at = case when p_entitled then null else v.plan_expires_at end
  where id = v.id;
  return 'applied';
end $$;

revoke all on function public.link_stripe_customer(uuid, text) from public, anon, authenticated;
revoke all on function public.apply_stripe_subscription(text, uuid, text, text, text, text, timestamptz, boolean, boolean, timestamptz) from public, anon, authenticated;
grant execute on function public.link_stripe_customer(uuid, text) to service_role;
grant execute on function public.apply_stripe_subscription(text, uuid, text, text, text, text, timestamptz, boolean, boolean, timestamptz) to service_role;

-- A held payment now also marks the access as Stripe's, so cancelling later ends it.
create or replace function public.ensure_my_profile(p_name text default null)
returns table (team_id text, team_name text, plan text, is_admin boolean, plan_expires_at timestamptz)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  v_uid uuid := auth.uid();
  v_email text;
  v_trial text;
  v_trial_days integer := 0;
  v_team text;
  v_pending public.pending_entitlements%rowtype;
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  select u.email, u.raw_app_meta_data->>'trial_days' into v_email, v_trial
    from auth.users u where u.id = v_uid;
  if v_trial ~ '^[0-9]{1,3}$' then v_trial_days := least(v_trial::integer, 365); end if;

  if not exists (select 1 from public.profiles p where p.id = v_uid and p.team_id is not null) then
    v_team := 'u-' || left(replace(v_uid::text, '-', ''), 16);
    insert into public.teams (id, name)
    values (v_team, left(coalesce(nullif(btrim(p_name), ''), v_email, 'My workspace'), 80))
    on conflict (id) do nothing;
    insert into public.profiles (id, team_id, is_admin, email, plan, plan_expires_at)
    values (v_uid, v_team, false, v_email,
            case when v_trial_days > 0 then 'pro' else 'free' end,
            case when v_trial_days > 0 then now() + make_interval(days => v_trial_days) end)
    on conflict (id) do update set team_id = excluded.team_id
      where public.profiles.team_id is null;
  end if;

  select * into v_pending from public.pending_entitlements pe where pe.email = lower(v_email);
  if found then
    update public.profiles p
       set plan = v_pending.plan, plan_expires_at = null,
           stripe_customer = coalesce(v_pending.stripe_customer, p.stripe_customer),
           billing_entitled = (v_pending.plan = 'pro' and v_pending.stripe_customer is not null)
     where p.id = v_uid;
    delete from public.pending_entitlements pe where pe.email = lower(v_email);
  end if;

  -- A free month that has run out drops to Free (expiry kept, so the app can
  -- say when it ended).
  update public.profiles p set plan = 'free'
   where p.id = v_uid and p.plan = 'pro'
     and p.plan_expires_at is not null and p.plan_expires_at <= now();

  return query
    select p.team_id, t.name, p.plan, p.is_admin, p.plan_expires_at
      from public.profiles p left join public.teams t on t.id = p.team_id
     where p.id = v_uid;
end $$;
revoke all on function public.ensure_my_profile(text) from public, anon;
grant execute on function public.ensure_my_profile(text) to authenticated;
