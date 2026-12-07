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
