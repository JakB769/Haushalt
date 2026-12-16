-- Nachtrag 16.12.2026: set_untis_feed nimmt auch den Untis-Mobile-Zugang an (Schule, Benutzer, Schlüssel).
-- Nur nötig, wenn sql/webuntis.sql schon vorher ausgeführt wurde.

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

notify pgrst, 'reload schema';
