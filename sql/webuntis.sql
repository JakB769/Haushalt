-- WebUntis-Stundenpläne im Familienkalender
-- Einmal im Supabase-Dashboard unter "SQL Editor" ausführen, nachdem die Edge Function "webuntis" angelegt ist (JWT-Prüfung aus).
-- Die privaten iCal-Links liegen nur in untis_feeds und sind für die App NICHT lesbar.
-- Die Edge Function holt die Links stündlich und schreibt die Stunden/Prüfungen nach untis_events.

create table if not exists public.untis_feeds (
  person_id   text primary key,
  url         text not null,
  last_sync   timestamptz,
  last_error  text,
  n_total     int not null default 0,
  n_exam      int not null default 0,
  n_cancel    int not null default 0
);
alter table public.untis_feeds enable row level security;   -- keine Policy: nur die Edge Function (Service-Schlüssel) liest

create table if not exists public.untis_events (
  id          bigint generated always as identity primary key,
  person_id   text not null,
  title       text not null,
  day         date not null,
  start_time  time,
  end_time    time,
  kind        text not null default 'lesson',   -- lesson | exam | cancel | event (ganztägig)
  info        text
);
create index if not exists untis_events_day_idx on public.untis_events (day);
alter table public.untis_events enable row level security;
drop policy if exists "untis lesen" on public.untis_events;
create policy "untis lesen" on public.untis_events for select to anon, authenticated using (true);
grant select on public.untis_events to anon, authenticated;

-- Link speichern (leer = Verbindung trennen). Nur WebUntis-Adressen.
create or replace function public.set_untis_feed(p_person text, p_url text, pin text) returns void
language plpgsql security definer set search_path = public as $$
declare u text := trim(coalesce(p_url, ''));
begin
  perform public.check_pin($3);
  if coalesce(trim(p_person), '') = '' then raise exception 'Person fehlt'; end if;
  if u = '' then
    delete from public.untis_feeds where person_id = p_person;
    delete from public.untis_events where person_id = p_person;
    return;
  end if;
  u := regexp_replace(u, '^webcals?://', 'https://', 'i');
  -- iCal-Link oder Untis-Mobile-Zugang (untis://setschool?url=…&school=…&user=…&key=…)
  if length(u) > 1000 or not (
       u ~* '^https://[a-z0-9.-]+\.(webuntis\.com|untis\.at|untis\.com)(:[0-9]+)?/'
    or (u ~* '^untis://setschool\?' and u ~* '[?&]url=[a-z0-9.-]+\.(webuntis\.com|untis\.at|untis\.com)(&|$)'
        and u ~* '[?&]school=[^&]+' and u ~* '[?&]user=[^&]+' and u ~* '[?&]key=[A-Z2-7]{8,}')
  ) then
    raise exception 'Das ist kein WebUntis-Link';
  end if;
  insert into public.untis_feeds (person_id, url) values (p_person, u)
  on conflict (person_id) do update set url = excluded.url, last_sync = null, last_error = null;
end $$;

-- Status für die Einstellungen (ohne Link)
create or replace function public.untis_status()
returns table (person_id text, last_sync timestamptz, last_error text, n_total int, n_exam int, n_cancel int)
language sql security definer set search_path = public as $$
  select person_id, last_sync, last_error, n_total, n_exam, n_cancel from public.untis_feeds;
$$;

grant execute on function public.set_untis_feed(text, text, text) to anon, authenticated;
grant execute on function public.untis_status() to anon, authenticated;

-- stündlich abgleichen (Minute 7)
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.unschedule('haushalt-webuntis') where exists (select 1 from cron.job where jobname = 'haushalt-webuntis');
select cron.schedule('haushalt-webuntis', '7 * * * *', $$
  select net.http_post(
    url := 'https://zkgeecizzzwzfpvcwejm.supabase.co/functions/v1/webuntis',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
$$);

notify pgrst, 'reload schema';
