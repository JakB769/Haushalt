// WebUntis-Stundenpläne in den Familienkalender holen.
// Läuft stündlich (pg_cron, siehe sql/webuntis.sql) und direkt nach dem Eintragen eines Links in der App ({"person":"jakob"}).
// Für jede Person in untis_feeds wird der private iCal-Link von WebUntis geladen, die Termine werden
// eingeteilt (Prüfung / Entfall / normale Stunde) und in untis_events ersetzt.
// Die Links selbst verlassen die Datenbank nie Richtung App.
// JWT-Prüfung aus: die Funktion gibt nichts Privates zurück, nur Anzahlen.
import { createClient } from "npm:@supabase/supabase-js@2";

const TZ = "Europe/Vienna";
const PAST_DAYS = 14, FUTURE_DAYS = 200;
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, apikey, authorization", "Access-Control-Allow-Methods": "POST, OPTIONS" };

type Row = { person_id: string; title: string; day: string; start_time: string | null; end_time: string | null; kind: string; info: string | null };

// Prüfungen erkennen (Schularbeit, Test, Klausur, Lernzielkontrolle …)
const EXAM = /(prüfung|pruefung|schularbeit|klausur|klassenarbeit|\btest\b|exam|lernzielkontrolle|\blzk\b|\bsa\b|\bscha\b|überprüfung|leistungsfeststellung)/i;
const CANCEL = /(entf(ä|ae)llt|entfall|ausfall|f(ä|ae)llt aus|cancel+ed|storniert|abgesagt)/i;

// iCal-Text: gefaltete Zeilen zusammensetzen, in Ereignisse zerlegen
export function parseIcs(text: string) {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").split("\n");
  const evs: Record<string, { v: string; p: Record<string, string> }>[] = [];
  let cur: Record<string, { v: string; p: Record<string, string> }> | null = null;
  for (const l of lines) {
    if (l === "BEGIN:VEVENT") { cur = {}; continue; }
    if (l === "END:VEVENT") { if (cur) evs.push(cur); cur = null; continue; }
    if (!cur) continue;
    const i = l.indexOf(":");
    if (i < 0) continue;
    const [name, ...ps] = l.slice(0, i).split(";");
    const p: Record<string, string> = {};
    for (const x of ps) { const j = x.indexOf("="); if (j > 0) p[x.slice(0, j).toUpperCase()] = x.slice(j + 1).replace(/^"|"$/g, ""); }
    const key = name.toUpperCase();
    if (!(key in cur)) cur[key] = { v: l.slice(i + 1), p };
  }
  return evs;
}
const unesc = (s?: string) => (s ?? "").replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1").trim();

// Zeitpunkt aus iCal -> Tag und Uhrzeit in Wien
function local(d: Date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("de-AT", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
export function icsTime(f?: { v: string; p: Record<string, string> }): { day: string; time: string | null } | null {
  if (!f) return null;
  const m = f.v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
  if (!m) return null;
  const day = `${m[1]}-${m[2]}-${m[3]}`;
  if (!m[4] || f.p.VALUE === "DATE") return { day, time: null };
  if (m[7]) return local(new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0))));
  // TZID oder „schwebend“: WebUntis liefert Ortszeit der Schule (Österreich/Deutschland = Wien-Zeit)
  return { day, time: `${m[4]}:${m[5]}` };
}

export function toRows(person: string, text: string, from: string, to: string): Row[] {
  const out: Row[] = [], seen = new Set<string>();
  for (const e of parseIcs(text)) {
    const s = icsTime(e.DTSTART), en = icsTime(e.DTEND);
    if (!s || s.day < from || s.day > to) continue;
    const summary = unesc(e.SUMMARY?.v), desc = unesc(e.DESCRIPTION?.v), loc = unesc(e.LOCATION?.v), cat = unesc(e.CATEGORIES?.v);
    const status = (e.STATUS?.v || "").toUpperCase();
    const all = [summary, desc, cat].join(" ");
    // event = ganztägiger Schultermin (Wandertag, Ferien …), wird wie Prüfungen immer gezeigt
    const kind = status === "CANCELLED" || CANCEL.test(all) ? "cancel" : EXAM.test(all) ? "exam" : s.time ? "lesson" : "event";
    const title = (summary || desc.split("\n")[0] || "Schule").slice(0, 80);
    const k = [s.day, s.time, title, kind].join("|");
    if (seen.has(k)) continue;
    seen.add(k);
    const info = [loc && "📍 " + loc, desc && desc !== summary ? desc : ""].filter(Boolean).join("\n").slice(0, 300) || null;
    // ganztägig mit DTEND am Folgetag zählt nur für den ersten Tag
    out.push({ person_id: person, title, day: s.day, start_time: s.time, end_time: s.time && en && en.day === s.day ? en.time : null, kind, info });
  }
  return out;
}

const addDays = (k: string, n: number) => { const d = new Date(k + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_SECRET_KEY") || (() => { try { const k = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); return k.default || Object.values(k)[0]; } catch { return ""; } })();
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, key as string);
  let only = "";
  try { only = String((await req.json())?.person || ""); } catch { /* leerer Aufruf vom Cron */ }

  let q = sb.from("untis_feeds").select("person_id,url");
  if (only) q = q.eq("person_id", only);
  const { data: feeds, error } = await q;
  if (error) return new Response(JSON.stringify({ fehler: error.message }), { status: 500, headers: { ...CORS, "Content-Type": "application/json" } });

  const today = local(new Date()).day, from = addDays(today, -PAST_DAYS), to = addDays(today, FUTURE_DAYS);
  const result: Record<string, unknown> = {};
  for (const f of feeds ?? []) {
    try {
      const r = await fetch(f.url.replace(/^webcals?:\/\//i, "https://"), { headers: { "User-Agent": "Haushalt-App Kalender", Accept: "text/calendar,*/*" }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(r.status === 401 || r.status === 403 || r.status === 404 ? `Link ungültig oder abgelaufen (${r.status})` : `WebUntis antwortet mit ${r.status}`);
      const text = await r.text();
      if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error("Der Link liefert keinen Kalender (iCal)");
      const rows = toRows(f.person_id, text, from, to);
      // ersetzen: alte Einträge dieser Person raus, neue rein
      const del = await sb.from("untis_events").delete().eq("person_id", f.person_id);
      if (del.error) throw new Error(del.error.message);
      for (let i = 0; i < rows.length; i += 500) {
        const ins = await sb.from("untis_events").insert(rows.slice(i, i + 500));
        if (ins.error) throw new Error(ins.error.message);
      }
      const n = { n_total: rows.length, n_exam: rows.filter((x) => x.kind === "exam").length, n_cancel: rows.filter((x) => x.kind === "cancel").length };
      await sb.from("untis_feeds").update({ ...n, last_sync: new Date().toISOString(), last_error: null }).eq("person_id", f.person_id);
      result[f.person_id] = n;
    } catch (e) {
      const msg = String((e as Error).message || e).slice(0, 200);
      await sb.from("untis_feeds").update({ last_sync: new Date().toISOString(), last_error: msg }).eq("person_id", f.person_id);
      result[f.person_id] = { fehler: msg };
    }
  }
  return new Response(JSON.stringify(result), { headers: { ...CORS, "Content-Type": "application/json" } });
});
