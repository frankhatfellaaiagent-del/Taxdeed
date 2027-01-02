-- Tax Deed Radar sync schema: teams, profiles, and per-user / per-team state.
-- Recovered from the live project's migration history (it was applied there but
-- never committed), so the whole schema can be rebuilt from this folder.

create table if not exists public.teams (
  id text primary key,
  name text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  team_id text references public.teams(id) on delete set null,
  is_admin boolean not null default false,
  email text,
  created_at timestamptz not null default now()
);

create table if not exists public.user_state (
  user_id uuid not null references auth.users(id) on delete cascade,
  key text not null,                       -- 'interest' | 'prefs' | 'lists'
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (user_id, key)
);

create table if not exists public.team_state (
  team_id text not null references public.teams(id) on delete cascade,
  key text not null,                       -- 'buybox' | 'lists'
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (team_id, key)
);

-- Resolve the signed-in user's team without RLS recursion on profiles.
create or replace function public.current_team_id()
returns text
language sql
stable
security definer
set search_path = public
as $$ select team_id from public.profiles where id = auth.uid() $$;

-- Row-level security: a user sees only their own rows and their team's rows.
alter table public.teams enable row level security;
alter table public.profiles enable row level security;
alter table public.user_state enable row level security;
alter table public.team_state enable row level security;

drop policy if exists "read own profile" on public.profiles;
create policy "read own profile" on public.profiles
  for select using (id = auth.uid());

drop policy if exists "read own team" on public.teams;
create policy "read own team" on public.teams
  for select using (id = public.current_team_id());

drop policy if exists "user_state all own" on public.user_state;
create policy "user_state all own" on public.user_state
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists "team_state read" on public.team_state;
create policy "team_state read" on public.team_state
  for select using (team_id = public.current_team_id());

drop policy if exists "team_state insert" on public.team_state;
create policy "team_state insert" on public.team_state
  for insert with check (team_id = public.current_team_id());

drop policy if exists "team_state update" on public.team_state;
create policy "team_state update" on public.team_state
  for update using (team_id = public.current_team_id()) with check (team_id = public.current_team_id());

-- Realtime: publish changes on the two state tables; full row so filters +
-- payloads are complete on updates.
alter table public.user_state replica identity full;
alter table public.team_state replica identity full;
alter publication supabase_realtime add table public.user_state;
alter publication supabase_realtime add table public.team_state;
