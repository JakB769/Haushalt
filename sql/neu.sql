-- Neue Bereiche der Haushalt-App: Einkaufsliste, Essensplan, Frieda (Füttern),
-- wiederkehrende Termine und Erinnerungen (Push).
-- Einmal im Supabase-Dashboard unter "SQL Editor" ausführen. Mehrfach ausführen schadet nicht.
-- Lesen darf jeder mit dem App-Schlüssel (wie bei entries), schreiben nur über die
-- Funktionen mit dem Familien-PIN. check_pin(pin) wirft bei falschem PIN einen Fehler.

------------------------------------------------------------------ Einkaufsliste
create table if not exists public.shopping_items (
  id          bigint generated always as identity primary key,
  name        text not null check (char_length(name) between 1 and 60),
  done        boolean not null default false,
  created_at  timestamptz not null default now(),
  done_at     timestamptz
);
alter table public.shopping_items enable row level security;
drop policy if exists "shopping lesen" on public.shopping_items;
create policy "shopping lesen" on public.shopping_items for select to anon, authenticated using (true);
grant select on public.shopping_items to anon, authenticated;

create or replace function public.shop_add(p_name text, pin text) returns bigint
language plpgsql security definer set search_path = public as $$
declare new_id bigint;
begin
  perform public.check_pin(pin);
  insert into public.shopping_items (name) values (left(trim(p_name), 60)) returning id into new_id;
  return new_id;
end $$;

create or replace function public.shop_set(p_id bigint, p_done boolean, pin text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.check_pin(pin);
  update public.shopping_items set done = p_done, done_at = case when p_done then now() end where id = p_id;
end $$;

create or replace function public.shop_del(p_id bigint, pin text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.check_pin(pin);
  delete from public.shopping_items where id = p_id;
end $$;

create or replace function public.shop_clear(pin text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.check_pin(pin);
  delete from public.shopping_items where done;
end $$;

------------------------------------------------------------------ Essensplan
create table if not exists public.meal_plan (
  day          date primary key,
  dish         text not null check (char_length(dish) between 1 and 80),
  cook         text,
  ingredients  text check (ingredients is null or char_length(ingredients) <= 600),
  updated_at   timestamptz not null default now()
);
alter table public.meal_plan enable row level security;
drop policy if exists "meal lesen" on public.meal_plan;
create policy "meal lesen" on public.meal_plan for select to anon, authenticated using (true);
grant select on public.meal_plan to anon, authenticated;

create or replace function public.meal_save(p_day date, p_dish text, p_cook text, p_ingredients text, pin text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.check_pin(pin);
  insert into public.meal_plan (day, dish, cook, ingredients, updated_at)
  values (p_day, trim(p_dish), nullif(p_cook, ''), nullif(trim(p_ingredients), ''), now())
  on conflict (day) do update set dish = excluded.dish, cook = excluded.cook,
    ingredients = excluded.ingredients, updated_at = now();
end $$;

create or replace function public.meal_delete(p_day date, pin text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.check_pin(pin);
  delete from public.meal_plan where day = p_day;
end $$;

------------------------------------------------------------------ Frieda: Füttern
create table if not exists public.pet_log (
  id         bigint generated always as identity primary key,
  kind       text not null check (kind in ('futter')),
  person_id  text,
  ts         timestamptz not null default now()
);
create index if not exists pet_log_ts_idx on public.pet_log (ts);
alter table public.pet_log enable row level security;
drop policy if exists "pet lesen" on public.pet_log;
create policy "pet lesen" on public.pet_log for select to anon, authenticated using (true);
grant select on public.pet_log to anon, authenticated;

create or replace function public.pet_add(p_kind text, p_person text, p_ts timestamptz, pin text) returns bigint
language plpgsql security definer set search_path = public as $$
declare new_id bigint;
begin
  perform public.check_pin(pin);
  insert into public.pet_log (kind, person_id, ts) values (p_kind, nullif(p_person, ''), coalesce(p_ts, now()))
  returning id into new_id;
  return new_id;
end $$;

create or replace function public.pet_delete(p_id bigint, pin text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.check_pin(pin);
  delete from public.pet_log where id = p_id;
end $$;

------------------------------------------------------------------ Wiederkehrende Termine
alter table public.calendar_events add column if not exists repeat text
  check (repeat is null or repeat in ('daily','weekly','biweekly','monthly','yearly'));
alter table public.calendar_events add column if not exists repeat_until date;

-- alte Fassungen ersetzen (gleicher Name, neue Felder am Ende mit Standardwert,
-- damit noch offene alte App-Versionen weiter speichern können)
drop function if exists public.add_event(text, date, time, time, text, text, text);
drop function if exists public.update_event(bigint, text, date, time, time, text, text, text);

create or replace function public.add_event(
  p_title text, p_day date, p_start time, p_end time, p_person text, p_note text, pin text,
  p_repeat text default null, p_until date default null
) returns bigint
language plpgsql security definer set search_path = public as $$
declare new_id bigint;
begin
  perform public.check_pin(pin);
  insert into public.calendar_events (title, day, start_time, end_time, person_id, note, repeat, repeat_until)
  values (trim(p_title), p_day, p_start, p_end, nullif(p_person, ''), nullif(trim(p_note), ''),
          nullif(p_repeat, ''), case when nullif(p_repeat, '') is not null then p_until end)
  returning id into new_id;
  return new_id;
end $$;

create or replace function public.update_event(
  p_id bigint, p_title text, p_day date, p_start time, p_end time, p_person text, p_note text, pin text,
  p_repeat text default null, p_until date default null
) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.check_pin(pin);
  update public.calendar_events
     set title = trim(p_title), day = p_day, start_time = p_start, end_time = p_end,
         person_id = nullif(p_person, ''), note = nullif(trim(p_note), ''),
         repeat = nullif(p_repeat, ''), repeat_until = case when nullif(p_repeat, '') is not null then p_until end
   where id = p_id;
end $$;

------------------------------------------------------------------ Erinnerungen (Push)
-- Nicht öffentlich lesbar: nur die Funktionen und der Server dürfen ran.
create table if not exists public.push_subs (
  endpoint    text primary key,
  sub         jsonb not null,
  person_id   text,
  prefs       jsonb not null default '{}'::jsonb,
  updated_at  timestamptz not null default now()
);
alter table public.push_subs enable row level security;

create table if not exists public.push_sent (
  key   text primary key,
  at    timestamptz not null default now()
);
alter table public.push_sent enable row level security;

create or replace function public.push_save(p_endpoint text, p_sub jsonb, p_person text, p_prefs jsonb, pin text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.check_pin(pin);
  insert into public.push_subs (endpoint, sub, person_id, prefs, updated_at)
  values (p_endpoint, p_sub, nullif(p_person, ''), coalesce(p_prefs, '{}'::jsonb), now())
  on conflict (endpoint) do update set sub = excluded.sub, person_id = excluded.person_id,
    prefs = excluded.prefs, updated_at = now();
end $$;

create or replace function public.push_delete(p_endpoint text, pin text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.check_pin(pin);
  delete from public.push_subs where endpoint = p_endpoint;
end $$;

------------------------------------------------------------------ Rechte
grant execute on function public.shop_add(text, text) to anon, authenticated;
grant execute on function public.shop_set(bigint, boolean, text) to anon, authenticated;
grant execute on function public.shop_del(bigint, text) to anon, authenticated;
grant execute on function public.shop_clear(text) to anon, authenticated;
grant execute on function public.meal_save(date, text, text, text, text) to anon, authenticated;
grant execute on function public.meal_delete(date, text) to anon, authenticated;
grant execute on function public.pet_add(text, text, timestamptz, text) to anon, authenticated;
grant execute on function public.pet_delete(bigint, text) to anon, authenticated;
grant execute on function public.add_event(text, date, time, time, text, text, text, text, date) to anon, authenticated;
grant execute on function public.update_event(bigint, text, date, time, time, text, text, text, text, date) to anon, authenticated;
grant execute on function public.push_save(text, jsonb, text, jsonb, text) to anon, authenticated;
grant execute on function public.push_delete(text, text) to anon, authenticated;

notify pgrst, 'reload schema';
