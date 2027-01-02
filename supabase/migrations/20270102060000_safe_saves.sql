-- Saves that can't silently overwrite each other.
--
-- Every user_state / team_state row carries a revision the SERVER advances on
-- each write. The app reads a row, applies only its own change, and writes back
-- with "...where rev = <the one I read>". If a teammate (or the same person's
-- phone) saved in between, zero rows match and the app re-reads and tries again,
-- so both changes survive. updated_at is also stamped here, so "which is newer"
-- never depends on a customer's device clock.
--
-- Safe with the app version already live: its plain upserts keep working.

alter table public.user_state add column if not exists rev bigint not null default 1;
alter table public.team_state add column if not exists rev bigint not null default 1;

create or replace function public.stamp_state_row()
returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.rev := 1;
    new.updated_at := clock_timestamp();
  else
    new.rev := old.rev + 1;
    new.updated_at := greatest(clock_timestamp(), old.updated_at + interval '1 millisecond');
  end if;
  return new;
end $$;
revoke all on function public.stamp_state_row() from public, anon, authenticated;

drop trigger if exists user_state_stamp on public.user_state;
create trigger user_state_stamp before insert or update on public.user_state
  for each row execute function public.stamp_state_row();
drop trigger if exists team_state_stamp on public.team_state;
create trigger team_state_stamp before insert or update on public.team_state
  for each row execute function public.stamp_state_row();

-- Table privileges down to what the app uses. Row-level security already blocks
-- these; this is the second lock (and TRUNCATE is not covered by RLS at all).
revoke all on public.pending_entitlements, public.signup_attempts, public.trial_codes, public.analysis_usage
  from anon, authenticated;
revoke all on public.profiles, public.teams, public.parcel_analysis, public.user_state, public.team_state
  from anon;
revoke insert, update, delete, truncate, references, trigger
  on public.profiles, public.teams, public.parcel_analysis from authenticated;
revoke truncate, references, trigger on public.user_state, public.team_state from authenticated;
revoke delete on public.team_state from authenticated;
