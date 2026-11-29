-- Tape: allow the Ultra plan in the access table. Run once in the Supabase SQL editor, after tape_access.sql.
alter table public.tape_access drop constraint if exists tape_access_plan_check;
alter table public.tape_access add constraint tape_access_plan_check check (plan in ('pro', 'smart', 'ultra'));
