-- Startet die Erinnerungen alle 15 Minuten. Erst ausführen, wenn die Edge Function
-- "erinnerungen" (supabase/functions/erinnerungen) angelegt ist und die Secrets gesetzt sind.
-- <CRON_SECRET> durch denselben Wert ersetzen wie im Secret CRON_SECRET.
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('haushalt-erinnerungen') where exists (select 1 from cron.job where jobname = 'haushalt-erinnerungen');
select cron.schedule('haushalt-erinnerungen', '*/15 * * * *', $$
  select net.http_post(
    url := 'https://zkgeecizzzwzfpvcwejm.supabase.co/functions/v1/erinnerungen',
    headers := '{"Content-Type": "application/json", "x-cron-secret": "<CRON_SECRET>"}'::jsonb,
    body := '{}'::jsonb
  );
$$);
