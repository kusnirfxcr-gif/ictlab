-- Tape: plán Ultra v tabulce přístupů. Spusť jednou v Supabase (SQL Editor -> New query -> vlož celé -> Run), po tape_access.sql.
alter table public.tape_access drop constraint if exists tape_access_plan_check;
alter table public.tape_access add constraint tape_access_plan_check check (plan in ('pro', 'smart', 'ultra'));

create or replace function public.tape_grant(p_email text, p_plan text, p_days int default 31)
returns text language plpgsql security definer set search_path = public as $$
declare uid uuid;
begin
  if p_plan not in ('pro', 'smart', 'ultra') then return 'Plán musí být pro, smart nebo ultra.'; end if;
  select id into uid from auth.users where lower(email) = lower(trim(p_email));
  if uid is null then return 'Účet s tímto e-mailem neexistuje. Zákazník se musí nejdřív v Tape zaregistrovat.'; end if;
  insert into public.tape_access (user_id, plan, valid_until, updated_at)
  values (uid, p_plan, case when p_days is null then null else now() + make_interval(days => p_days) end, now())
  on conflict (user_id) do update
    set plan = excluded.plan, valid_until = excluded.valid_until, updated_at = now();
  return 'Hotovo: ' || p_email || ' má plán ' || p_plan
         || case when p_days is null then ' bez konce.' else ' na ' || p_days || ' dní.' end;
end $$;
revoke all on function public.tape_grant(text, text, int) from public, anon, authenticated;

-- Pak si dej Ultra bez konce (e-mail přepiš na svůj):
--   select public.tape_grant('tvuj@email.cz', 'ultra', null);
