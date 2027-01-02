-- current_team_id() is only meaningful for a signed-in user (it reads the row
-- for auth.uid()). Keep EXECUTE for the RLS policies (authenticated role);
-- remove it from anon and the public catch-all.
revoke execute on function public.current_team_id() from public;
revoke execute on function public.current_team_id() from anon;
grant execute on function public.current_team_id() to authenticated;
