-- Familienkalender: Tabelle + Funktionen
-- Einmal im Supabase-Dashboard unter "SQL Editor" ausführen.
-- Lesen darf jeder mit dem App-Schlüssel (wie bei entries),
-- Schreiben nur über die Funktionen unten mit dem Familien-PIN.
-- Annahme: public.check_pin(pin text) wirft einen Fehler, wenn der PIN falsch ist
-- (so verhält sich die App beim PIN-Dialog).

create table if not exists public.calendar_events (
  id          bigint generated always as identity primary key,
  title       text not null check (char_length(title) between 1 and 80),
  day         date not null,
  start_time  time,            -- leer = ganztägig
  end_time    time,
  person_id   text,            -- leer = ganze Familie
  note        text check (note is null or char_length(note) <= 300),
  created_at  timestamptz not null default now()
);

create index if not exists calendar_events_day_idx on public.calendar_events (day);

alter table public.calendar_events enable row level security;

drop policy if exists "calendar lesen" on public.calendar_events;
create policy "calendar lesen" on public.calendar_events
  for select to anon, authenticated using (true);

-- Termin anlegen
create or replace function public.add_event(
  p_title text, p_day date, p_start time, p_end time,
  p_person text, p_note text, pin text
) returns bigint
language plpgsql security definer set search_path = public as $$
declare new_id bigint;
begin
  perform public.check_pin($7);
  insert into public.calendar_events (title, day, start_time, end_time, person_id, note)
  values (trim(p_title), p_day, p_start, p_end, nullif(p_person, ''), nullif(trim(p_note), ''))
  returning id into new_id;
  return new_id;
end $$;

-- Termin ändern
create or replace function public.update_event(
  p_id bigint, p_title text, p_day date, p_start time, p_end time,
  p_person text, p_note text, pin text
) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.check_pin($8);
  update public.calendar_events
     set title = trim(p_title), day = p_day, start_time = p_start, end_time = p_end,
         person_id = nullif(p_person, ''), note = nullif(trim(p_note), '')
   where id = p_id;
end $$;

-- Termin löschen
create or replace function public.delete_event(p_id bigint, pin text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.check_pin($2);
  delete from public.calendar_events where id = p_id;
end $$;

grant select on public.calendar_events to anon, authenticated;
grant execute on function public.add_event(text, date, time, time, text, text, text) to anon, authenticated;
grant execute on function public.update_event(bigint, text, date, time, time, text, text, text) to anon, authenticated;
grant execute on function public.delete_event(bigint, text) to anon, authenticated;

-- Damit die App die neuen Funktionen sofort sieht
notify pgrst, 'reload schema';
