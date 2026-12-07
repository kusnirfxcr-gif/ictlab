-- Tape: security hardening from the audit of 7. 12. 2026.
-- Run once in Supabase: SQL Editor -> New query -> paste everything -> Run. Safe to run again.
-- It only takes rights away from the browser (anon and signed-in users). The Stripe webhook and the
-- owner tools (tape_grant, tape_mark) run with the service role or as security definer and are not affected.

-- 1) Plans and admins are written only by the server, never from the browser.
--    Without this, a permissive policy on tape_access would let anyone give themselves Ultra.
revoke insert, update, delete on public.tape_access from anon, authenticated;
revoke insert, update, delete on public.tape_admins from anon, authenticated;
revoke all on public.tape_access from anon;
revoke all on public.tape_admins from anon;

-- 2) Direct messages: the receiver may only mark a message as read, not rewrite its text or sender.
revoke update on public.tape_messages from anon, authenticated;
grant update (read_at) on public.tape_messages to authenticated;

-- 3) Profile pictures and banners: only images embedded in the profile, never an outside address
--    (an outside address would tell its owner the IP of everyone who opens the profile).
--    NOT VALID: checks new and changed rows only, existing rows stay as they are.
alter table public.tape_profiles drop constraint if exists tape_profiles_avatar_img;
alter table public.tape_profiles add constraint tape_profiles_avatar_img
  check (avatar is null or avatar ~ '^data:image/(png|jpe?g|webp|gif);base64,') not valid;
alter table public.tape_profiles drop constraint if exists tape_profiles_banner_img;
alter table public.tape_profiles add constraint tape_profiles_banner_img
  check (banner is null or banner ~ '^data:image/(png|jpe?g|webp|gif);base64,' or banner ~ '^fx:[a-z0-9_-]{1,20}$') not valid;
alter table public.tape_profiles drop constraint if exists tape_profiles_deco_name;
alter table public.tape_profiles add constraint tape_profiles_deco_name
  check (deco is null or deco ~ '^[a-z0-9_-]{1,20}$') not valid;

-- 4) Check (read only): every Tape table must have row-level security on.
--    The result should list every tape_ table with rls_on = true.
select c.relname as tabulka, c.relrowsecurity as rls_on
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' and c.relname like 'tape_%'
order by 1;

-- 5) Check (read only): all policies of the Tape tables. Send the result to Claude if anything looks off.
--    Watch for: a policy "to public" or "to anon" with using (true) on tape_data, tape_progress, tape_msgs,
--    tape_shots or tape_access (that would let strangers read journals or e-mails),
--    and an insert policy on tape_msgs that does not require the sender to be an admin.
select tablename as tabulka, policyname as pravidlo, cmd as akce, roles as kdo, qual as cteni, with_check as zapis
from pg_policies where schemaname = 'public' and tablename like 'tape_%'
order by tablename, cmd;

-- 6) Delete my account (right to erasure). Called from Settings -> Backup and data -> Delete account.
--    Deletes every row of the signed-in user in all tape_ tables (columns user_id, from_id, to_id) and then the
--    sign-in account itself. Payment records stay at Stripe, where the law requires them to be kept.
create or replace function public.tape_delete_me()
returns void language plpgsql security definer set search_path = public, auth as $$
declare me uuid := auth.uid(); r record;
begin
  if me is null then raise exception 'not signed in'; end if;
  for r in select c.table_name, c.column_name from information_schema.columns c
           join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
           where c.table_schema = 'public' and c.table_name like 'tape\_%' and c.column_name in ('user_id','from_id','to_id') and c.data_type = 'uuid'
  loop
    execute format('delete from public.%I where %I = $1', r.table_name, r.column_name) using me;
  end loop;
  delete from auth.users where id = me;
end $$;
revoke all on function public.tape_delete_me() from public, anon;
grant execute on function public.tape_delete_me() to authenticated;
