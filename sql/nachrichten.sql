-- Nachrichten für den Bildschirmschoner (Wandmodus): wer schreibt, Text, nach 1 Stunde weg.
-- Einmal im Supabase-Dashboard unter "SQL Editor" ausführen. Mehrfach ausführen schadet nicht.
-- Lesen darf jeder mit dem App-Schlüssel (nur noch gültige Nachrichten), schreiben nur mit Familien-PIN.
create table if not exists public.wall_messages (
  id          bigint generated always as identity primary key,
  sender      text not null check (char_length(sender) between 1 and 40),
  body        text not null check (char_length(body) between 1 and 200),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '1 hour'
);
alter table public.wall_messages enable row level security;
drop policy if exists "nachrichten lesen" on public.wall_messages;
create policy "nachrichten lesen" on public.wall_messages for select to anon, authenticated using (expires_at > now());
grant select on public.wall_messages to anon, authenticated;

create or replace function public.msg_add(p_sender text, p_body text, pin text) returns bigint
language plpgsql security definer set search_path = public as $$
declare new_id bigint;
begin
  perform public.check_pin(pin);
  delete from public.wall_messages where expires_at < now() - interval '1 day';
  insert into public.wall_messages (sender, body) values (left(trim(p_sender), 40), left(trim(p_body), 200)) returning id into new_id;
  return new_id;
end $$;

create or replace function public.msg_del(p_id bigint, pin text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.check_pin(pin);
  delete from public.wall_messages where id = p_id;
end $$;

grant execute on function public.msg_add(text, text, text) to anon, authenticated;
grant execute on function public.msg_del(bigint, text) to anon, authenticated;

-- Anzeigedauer wählbar (1 Stunde bis 7 Tage). Die alte Variante ohne Dauer bleibt für ältere App-Versionen.
create or replace function public.msg_add(p_sender text, p_body text, p_hours int, pin text) returns bigint
language plpgsql security definer set search_path = public as $$
declare new_id bigint;
begin
  perform public.check_pin(pin);
  delete from public.wall_messages where expires_at < now() - interval '1 day';
  insert into public.wall_messages (sender, body, expires_at)
  values (left(trim(p_sender), 40), left(trim(p_body), 200), now() + make_interval(hours => least(greatest(coalesce(p_hours, 1), 1), 168)))
  returning id into new_id;
  return new_id;
end $$;
grant execute on function public.msg_add(text, text, int, text) to anon, authenticated;
