-- Push-Schlüssel (erzeugt die Edge Function "erinnerungen" beim ersten Lauf) und Zeitplan alle 15 Minuten.
-- Erst ausführen, wenn die Edge Function angelegt ist (JWT-Prüfung aus).
create table if not exists public.push_config (
  id           int primary key default 1 check (id = 1),
  public_key   text not null,
  private_key  text not null
);
alter table public.push_config enable row level security;

-- nur der öffentliche Schlüssel ist für die App lesbar
create or replace function public.get_push_key() returns text
language sql security definer set search_path = public as $$
  select public_key from public.push_config where id = 1;
$$;
grant execute on function public.get_push_key() to anon, authenticated;

create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('haushalt-erinnerungen') where exists (select 1 from cron.job where jobname = 'haushalt-erinnerungen');
select cron.schedule('haushalt-erinnerungen', '*/15 * * * *', $$
  select net.http_post(
    url := 'https://zkgeecizzzwzfpvcwejm.supabase.co/functions/v1/erinnerungen',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb
  );
$$);

notify pgrst, 'reload schema';
