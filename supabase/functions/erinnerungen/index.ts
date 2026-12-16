// Erinnerungen der Haushalt-App als Push-Nachricht.
// Läuft alle 15 Minuten (pg_cron, siehe sql/erinnerungen_cron.sql) und schickt:
//  - Termine: 60 Minuten vorher, ganztägige morgens um 7 Uhr
//  - Frieda: ab 12 Uhr, wenn noch niemand Gassi war; ab 18:30, wenn sie noch kein Abendessen hatte
//  - Essen: Sonntag ab 17 Uhr, wenn für die nächste Woche weniger als 4 Tage geplant sind
// Die Push-Schlüssel erzeugt die Funktion beim ersten Lauf selbst und legt sie in push_config ab
// (nicht öffentlich lesbar; die App holt nur den öffentlichen Teil über get_push_key).
// Die Funktion darf jeder aufrufen: sie verschickt nur fällige Erinnerungen, jede nur einmal.
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const TZ = "Europe/Vienna";
const APP = "https://jakb769.github.io/Haushalt/";

type Ev = { id: number; title: string; day: string; start_time: string | null; person_id: string | null; repeat: string | null; repeat_until: string | null };
type Sub = { endpoint: string; sub: webpush.PushSubscription; person_id: string | null; prefs: Record<string, boolean> };

// Datum und Uhrzeit in Wien
function local(d: Date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("de-AT", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute, wd: p.weekday };
}
const addDays = (k: string, n: number) => { const d = new Date(k + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const diffDays = (a: string, b: string) => Math.round((Date.parse(a + "T12:00:00Z") - Date.parse(b + "T12:00:00Z")) / 864e5);
const toMin = (t: string) => +t.slice(0, 2) * 60 + +t.slice(3, 5);

// Findet der (evtl. wiederkehrende) Termin an diesem Tag statt?
export function occurs(e: Ev, k: string): boolean {
  if (!e.repeat) return e.day === k;
  if (k < e.day || (e.repeat_until && k > e.repeat_until)) return false;
  const n = diffDays(k, e.day);
  switch (e.repeat) {
    case "daily": return true;
    case "weekly": return n % 7 === 0;
    case "biweekly": return n % 14 === 0;
    case "monthly": return k.slice(8) === e.day.slice(8);
    case "yearly": return k.slice(5) === e.day.slice(5);
  }
  return false;
}

Deno.serve(async (req) => {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_SECRET_KEY") || (() => { try { const k = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); return k.default || Object.values(k)[0]; } catch { return ""; } })();
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, key as string);
  let { data: cfg } = await sb.from("push_config").select("public_key,private_key").eq("id", 1).maybeSingle();
  if (!cfg) {
    const k = webpush.generateVAPIDKeys();
    await sb.from("push_config").insert({ id: 1, public_key: k.publicKey, private_key: k.privateKey });
    ({ data: cfg } = await sb.from("push_config").select("public_key,private_key").eq("id", 1).maybeSingle());
    if (!cfg) return new Response("Schlüssel konnten nicht gespeichert werden", { status: 500 });
  }
  webpush.setVapidDetails(APP, cfg.public_key, cfg.private_key);

  const { data: subs } = await sb.from("push_subs").select("endpoint,sub,person_id,prefs");
  if (!subs?.length) return new Response("keine Geräte");
  const now = local(new Date()), today = now.day;
  const out: { key: string; title: string; body: string; kind: string; person?: string | null }[] = [];

  // Termine
  const { data: evs } = await sb.from("calendar_events").select("id,title,day,start_time,person_id,repeat,repeat_until").or(`day.eq.${today},repeat.not.is.null`);
  for (const e of (evs ?? []) as Ev[]) {
    if (!occurs(e, today)) continue;
    if (e.start_time) {
      const m = toMin(e.start_time) - now.min;
      if (m > 0 && m <= 60) out.push({ key: `ev:${e.id}:${today}`, kind: "termine", person: e.person_id, title: `📅 ${e.title}`, body: `Heute um ${e.start_time.slice(0, 5)} Uhr` });
    } else if (now.min >= 7 * 60) {
      out.push({ key: `evd:${e.id}:${today}`, kind: "termine", person: e.person_id, title: `📅 Heute: ${e.title}`, body: "Ganztägig" });
    }
  }

  // Frieda
  const start = new Date(); start.setUTCHours(0, 0, 0, 0); start.setUTCDate(start.getUTCDate() - 1);
  if (now.min >= 12 * 60) {
    const { data: g } = await sb.from("entries").select("ts").eq("task_id", "gassi").gte("ts", start.toISOString());
    if (!(g ?? []).some((x: { ts: string }) => local(new Date(x.ts)).day === today))
      out.push({ key: `gassi:${today}`, kind: "frieda", title: "🐕 Frieda wartet", body: "Heute war noch niemand mit ihr Gassi." });
  }
  if (now.min >= 18 * 60 + 30) {
    const { data: f } = await sb.from("pet_log").select("ts").eq("kind", "futter").gte("ts", start.toISOString());
    if (!(f ?? []).some((x: { ts: string }) => { const l = local(new Date(x.ts)); return l.day === today && l.min >= 15 * 60; }))
      out.push({ key: `futter:${today}`, kind: "frieda", title: "🥣 Frieda hat Hunger", body: "Sie hat heute noch kein Abendessen bekommen." });
  }

  // Essensplan für nächste Woche
  if (now.wd.startsWith("So") && now.min >= 17 * 60) {
    const mo = addDays(today, 1), so = addDays(today, 7);
    const { count } = await sb.from("meal_plan").select("day", { count: "exact", head: true }).gte("day", mo).lte("day", so);
    if ((count ?? 0) < 4) out.push({ key: `essen:${today}`, kind: "essen", title: "🍝 Essensplan", body: `Für nächste Woche sind erst ${count ?? 0} Tage geplant.` });
  }

  let sent = 0;
  for (const m of out) {
    // jede Erinnerung nur einmal
    const { error } = await sb.from("push_sent").insert({ key: m.key });
    if (error) continue;
    const prefKey = m.kind;
    const to = (subs as Sub[]).filter((s) => s.prefs?.[prefKey] !== false && (!m.person || !s.person_id || m.person.split(",").includes(s.person_id)));
    for (const s of to) {
      try {
        await webpush.sendNotification(s.sub, JSON.stringify({ title: m.title, body: m.body, tag: m.key, url: APP }), { TTL: 3600 });
        sent++;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) await sb.from("push_subs").delete().eq("endpoint", s.endpoint);
      }
    }
  }
  // alte Merker aufräumen
  await sb.from("push_sent").delete().lt("at", new Date(Date.now() - 14 * 864e5).toISOString());
  return new Response(JSON.stringify({ geplant: out.length, gesendet: sent }), { headers: { "Content-Type": "application/json" } });
});
