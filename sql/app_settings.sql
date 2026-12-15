-- Einstellungen der Haushalt-App (Personen, Farben, Aufgaben-Symbole) für alle Geräte.
-- Einmal im Supabase-Dashboard unter "SQL Editor" ausführen.
-- Annahme: check_pin(pin text) wirft einen Fehler, wenn der PIN falsch ist
-- (so verhält sich die App beim PIN-Dialog).

create table if not exists public.app_settings (
  id int primary key default 1 check (id = 1),
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.app_settings enable row level security;

drop policy if exists "app_settings lesen" on public.app_settings;
create policy "app_settings lesen" on public.app_settings
  for select to anon, authenticated using (true);

grant select on public.app_settings to anon, authenticated;

create or replace function public.save_settings(pin text, p_data jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.check_pin(pin);
  insert into public.app_settings (id, data, updated_at)
  values (1, p_data, now())
  on conflict (id) do update set data = excluded.data, updated_at = now();
end;
$$;

grant execute on function public.save_settings(text, jsonb) to anon, authenticated;
