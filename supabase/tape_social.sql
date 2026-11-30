-- Tape community: public profiles, follows, posts, likes, replies and direct messages.
-- Run once in Supabase: SQL Editor -> New query -> paste -> Run. Safe to run again.

create table if not exists public.tape_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  handle text unique check (handle ~ '^[a-z0-9_.]{2,24}$'),
  name text check (char_length(name) <= 30),
  bio text check (char_length(bio) <= 160),
  avatar text check (char_length(avatar) <= 120000),
  banner text check (char_length(banner) <= 260000),
  deco text check (char_length(deco) <= 20),
  badge text check (char_length(badge) <= 30),
  links jsonb not null default '{}'::jsonb,
  markets text[] not null default '{}',
  plan text,
  founder boolean not null default false,
  verified boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.tape_follows (
  follower uuid not null references public.tape_profiles(user_id) on delete cascade,
  followee uuid not null references public.tape_profiles(user_id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (follower, followee),
  check (follower <> followee)
);

create table if not exists public.tape_posts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.tape_profiles(user_id) on delete cascade,
  reply_to uuid references public.tape_posts(id) on delete cascade,
  body text not null default '' check (char_length(body) <= 1200),
  trade jsonb,
  created_at timestamptz not null default now()
);
create index if not exists tape_posts_time on public.tape_posts (created_at desc);
create index if not exists tape_posts_user on public.tape_posts (user_id, created_at desc);
create index if not exists tape_posts_reply on public.tape_posts (reply_to);

create table if not exists public.tape_likes (
  post_id uuid not null references public.tape_posts(id) on delete cascade,
  user_id uuid not null references public.tape_profiles(user_id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (post_id, user_id)
);

create table if not exists public.tape_messages (
  id uuid primary key default gen_random_uuid(),
  from_id uuid not null references public.tape_profiles(user_id) on delete cascade,
  to_id uuid not null references public.tape_profiles(user_id) on delete cascade,
  body text not null check (char_length(body) between 1 and 1000),
  created_at timestamptz not null default now(),
  read_at timestamptz,
  check (from_id <> to_id)
);
create index if not exists tape_messages_pair on public.tape_messages (from_id, to_id, created_at desc);
create index if not exists tape_messages_to on public.tape_messages (to_id, created_at desc);

alter table public.tape_profiles enable row level security;
alter table public.tape_follows enable row level security;
alter table public.tape_posts enable row level security;
alter table public.tape_likes enable row level security;
alter table public.tape_messages enable row level security;

-- profiles: everyone signed in can read; you edit only your own; founder and verified are set only by you as the owner, in SQL
drop policy if exists p_read on public.tape_profiles; create policy p_read on public.tape_profiles for select to authenticated using (true);
drop policy if exists p_ins on public.tape_profiles; create policy p_ins on public.tape_profiles for insert to authenticated with check (user_id = auth.uid() and founder = false and verified = false);
drop policy if exists p_upd on public.tape_profiles; create policy p_upd on public.tape_profiles for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create or replace function public.tape_profiles_guard() returns trigger language plpgsql as $$
begin
  if auth.role() = 'authenticated' then new.founder := old.founder; new.verified := old.verified; new.plan := old.plan; end if;
  -- the Wraith set (frame, banner, profile edge) is the founder's only
  if not coalesce(new.founder, false) then
    if new.deco = 'wraith' then new.deco := null; end if;
    if new.banner = 'fx:wraith' then new.banner := null; end if;
    if new.links ? '_card' then new.links := new.links - '_card'; end if;
  end if;
  new.updated_at := now(); return new;
end $$;
drop trigger if exists tape_profiles_guard on public.tape_profiles;
create trigger tape_profiles_guard before update on public.tape_profiles for each row execute function public.tape_profiles_guard();

drop policy if exists f_read on public.tape_follows; create policy f_read on public.tape_follows for select to authenticated using (true);
drop policy if exists f_ins on public.tape_follows; create policy f_ins on public.tape_follows for insert to authenticated with check (follower = auth.uid());
drop policy if exists f_del on public.tape_follows; create policy f_del on public.tape_follows for delete to authenticated using (follower = auth.uid());

drop policy if exists po_read on public.tape_posts; create policy po_read on public.tape_posts for select to authenticated using (true);
drop policy if exists po_ins on public.tape_posts; create policy po_ins on public.tape_posts for insert to authenticated with check (user_id = auth.uid());
drop policy if exists po_del on public.tape_posts; create policy po_del on public.tape_posts for delete to authenticated using (user_id = auth.uid());

drop policy if exists l_read on public.tape_likes; create policy l_read on public.tape_likes for select to authenticated using (true);
drop policy if exists l_ins on public.tape_likes; create policy l_ins on public.tape_likes for insert to authenticated with check (user_id = auth.uid());
drop policy if exists l_del on public.tape_likes; create policy l_del on public.tape_likes for delete to authenticated using (user_id = auth.uid());

drop policy if exists m_read on public.tape_messages; create policy m_read on public.tape_messages for select to authenticated using (auth.uid() in (from_id, to_id));
drop policy if exists m_ins on public.tape_messages; create policy m_ins on public.tape_messages for insert to authenticated with check (from_id = auth.uid());
drop policy if exists m_upd on public.tape_messages; create policy m_upd on public.tape_messages for update to authenticated using (to_id = auth.uid()) with check (to_id = auth.uid());

-- the plan shown on a profile comes from tape_access, kept in step by the server
create or replace function public.tape_profiles_plan() returns trigger language plpgsql security definer set search_path = public as $$
begin update public.tape_profiles set plan = new.plan where user_id = new.user_id; return new; end $$;
drop trigger if exists tape_access_plan on public.tape_access;
create trigger tape_access_plan after insert or update on public.tape_access for each row execute function public.tape_profiles_plan();

-- owner tool: mark a profile as founder or verified (run in SQL Editor only)
create or replace function public.tape_mark(p_email text, p_founder boolean, p_verified boolean)
returns text language plpgsql security definer set search_path = public as $$
declare uid uuid;
begin
  select id into uid from auth.users where lower(email) = lower(trim(p_email));
  if uid is null then return 'Účet s tímto e-mailem neexistuje.'; end if;
  insert into public.tape_profiles (user_id) values (uid) on conflict (user_id) do nothing;
  -- the profile row may not exist yet (community never opened): create it so the flag is not lost
  insert into public.tape_profiles (user_id, founder, verified) values (uid, p_founder, p_verified)
    on conflict (user_id) do update set founder = excluded.founder, verified = excluded.verified;
  return 'Hotovo: ' || p_email || ' founder=' || p_founder || ' verified=' || p_verified;
end $$;
revoke all on function public.tape_mark(text, boolean, boolean) from public, anon, authenticated;

-- a new profile takes its plan from tape_access right away
create or replace function public.tape_profiles_new() returns trigger language plpgsql security definer set search_path = public as $$
begin select plan into new.plan from public.tape_access where user_id = new.user_id; new.founder := coalesce(new.founder, false);
  if not new.founder then
    if new.deco = 'wraith' then new.deco := null; end if;
    if new.banner = 'fx:wraith' then new.banner := null; end if;
    if new.links ? '_card' then new.links := new.links - '_card'; end if;
  end if;
  return new; end $$;
drop trigger if exists tape_profiles_new on public.tape_profiles;
create trigger tape_profiles_new before insert on public.tape_profiles for each row execute function public.tape_profiles_new();
update public.tape_profiles p set plan = a.plan from public.tape_access a where a.user_id = p.user_id;
