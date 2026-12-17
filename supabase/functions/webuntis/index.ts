// WebUntis-Stundenpläne in den Familienkalender holen.
// Läuft stündlich (pg_cron, siehe sql/webuntis.sql) und direkt nach dem Eintragen eines Links in der App ({"person":"jakob"}).
// Für jede Person in untis_feeds wird ihr WebUntis-Kalender geladen, die Termine werden
// eingeteilt (Prüfung / Entfall / normale Stunde) und in untis_events ersetzt. Zwei Wege:
//  - iCal-Link (https://…webuntis.com/…), falls die Schule ihn für Schüler freigibt
//  - Untis-Mobile-Zugang (untis://setschool?url=…&school=…&user=…&key=…, aus Profil → Freigaben):
//    Anmeldung wie die Untis-App mit Einmal-Code aus dem Schlüssel, dann Stundenplan, Prüfungen und Ferien.
// Die Links selbst verlassen die Datenbank nie Richtung App.
// JWT-Prüfung aus: die Funktion gibt nichts Privates zurück, nur Anzahlen.
import { createClient } from "npm:@supabase/supabase-js@2";

const TZ = "Europe/Vienna";
const PAST_DAYS = 14, FUTURE_DAYS = 200, LESSON_DAYS = 70;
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

// ===== Untis-Mobile-Zugang =====
const HOSTOK = /^[a-z0-9.-]+\.(webuntis\.com|untis\.at|untis\.com)$/i;
export function parseMobile(u: string) {
  const q = new URL(u.replace(/^untis:\/\/setschool\?/i, "https://x/?")).searchParams;
  const host = (q.get("url") || "").replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  const m = { host, school: q.get("school") || "", user: q.get("user") || "", key: (q.get("key") || "").replace(/\s+/g, "").toUpperCase() };
  if (!HOSTOK.test(m.host) || !m.school || !m.user || !m.key) throw new Error("Zugangsdaten unvollständig");
  return m;
}
// Einmal-Code (TOTP, 30 s, 6 Stellen) aus dem Base32-Schlüssel, wie in der Untis-App
export async function totp(key: string, t = Date.now()) {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of key.replace(/=+$/, "")) { const v = A.indexOf(c); if (v < 0) throw new Error("Schlüssel ungültig"); bits += v.toString(2).padStart(5, "0"); }
  const raw = new Uint8Array(Math.floor(bits.length / 8)).map((_, i) => parseInt(bits.slice(i * 8, i * 8 + 8), 2));
  const msg = new Uint8Array(8);
  let c = Math.floor(t / 30000);
  for (let i = 7; i >= 0; i--) { msg[i] = c & 0xff; c = Math.floor(c / 256); }
  const k = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const h = new Uint8Array(await crypto.subtle.sign("HMAC", k, msg));
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1e6).padStart(6, "0");
}
const udate = (k: string) => k.replace(/-/g, "");
const kdate = (n: number | string) => { const s = String(n); return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`; };
const utime = (n?: number) => (n == null ? null : `${String(Math.floor(n / 100)).padStart(2, "0")}:${String(n % 100).padStart(2, "0")}`);
const names = (a?: { name?: string; longname?: string }[]) => (a ?? []).map((x) => x.longname || x.name).filter(Boolean).join(", ");

async function mobileRows(person: string, u: string, from: string, to: string): Promise<Row[]> {
  const m = parseMobile(u), base = `https://${m.host}/WebUntis`;
  const ua = { "User-Agent": "Mozilla/5.0 Haushalt-App", Accept: "application/json" };
  const school = encodeURIComponent(m.school);
  const login = await fetch(`${base}/jsonrpc_intern.do?m=getUserData2017&school=${school}&v=i2.2`, {
    method: "POST", headers: { ...ua, "Content-Type": "application/json" }, signal: AbortSignal.timeout(20000),
    body: JSON.stringify({ id: "haushalt", method: "getUserData2017", jsonrpc: "2.0", params: [{ auth: { clientTime: Date.now(), user: m.user, otp: await totp(m.key) } }] }),
  });
  const lj = await login.json().catch(() => null);
  if (!login.ok || !lj || lj.error) throw new Error("Anmeldung bei WebUntis fehlgeschlagen" + (lj?.error?.message ? ": " + lj.error.message : ` (${login.status})`));
  const sid = (login.headers.getSetCookie?.() ?? [login.headers.get("set-cookie") || ""]).join(";").match(/JSESSIONID=([^;]+)/)?.[1];
  if (!sid) throw new Error("WebUntis hat keine Sitzung geliefert");
  const cookie = `JSESSIONID=${sid}; schoolname=${encodeURIComponent("_" + btoa(unescape(encodeURIComponent(m.school))))}`;
  const get = async (path: string) => { const r = await fetch(`${base}${path}`, { headers: { ...ua, Cookie: cookie }, signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error(`WebUntis ${path.split("?")[0]}: ${r.status}`); return r.json(); };
  const rpc = async (method: string, params: unknown) => {
    const r = await fetch(`${base}/jsonrpc.do?school=${school}`, { method: "POST", headers: { ...ua, Cookie: cookie, "Content-Type": "application/json" }, signal: AbortSignal.timeout(20000), body: JSON.stringify({ id: "haushalt", method, params, jsonrpc: "2.0" }) });
    const j = await r.json().catch(() => null);
    if (!j || j.error) throw new Error(`WebUntis ${method}: ${j?.error?.message || r.status}`);
    return j.result;
  };
  const out: Row[] = [], exams: Row[] = [];
  try {
    const cfg = await get("/api/app/config");
    const user = cfg?.data?.loginServiceConfig?.user, me = user?.persons?.find((p: { id: number }) => p.id === user.personId);
    if (!user || !me) throw new Error("WebUntis: Person nicht gefunden");
    // Stundenplan: eine Woche zurück bis 10 Wochen voraus, in 4-Wochen-Stücken (Prüfungen und Ferien: ganzer Zeitraum)
    const lend = addDays(from, PAST_DAYS + LESSON_DAYS) < to ? addDays(from, PAST_DAYS + LESSON_DAYS) : to;
    for (let a = addDays(from, 7); a <= lend; a = addDays(a, 28)) {
      const b = addDays(a, 27) < lend ? addDays(a, 27) : lend;
      const tt = await rpc("getTimetable", { options: { element: { id: user.personId, type: me.type }, startDate: udate(a), endDate: udate(b), showLsText: true, showSubstText: true, showInfo: true, subjectFields: ["name", "longname"], roomFields: ["name"], teacherFields: ["name"] } });
      for (const l of tt ?? []) {
        const sh = (l.su ?? []).map((x: { name?: string }) => x.name).filter(Boolean).join("/"), su = names(l.su), ro = (l.ro ?? []).map((x: { name: string }) => x.name).join(", ");
        const txt = [l.lstext, l.substText, l.info].filter(Boolean).join(" · ");
        const kind = l.code === "cancelled" ? "cancel" : EXAM.test(txt) || l.activityType === "Prüfung" ? "exam" : "lesson";
        out.push({ person_id: person, title: (su || l.lstext || "Unterricht").slice(0, 80), day: kdate(l.date), start_time: utime(l.startTime), end_time: utime(l.endTime), kind,
          // 🏷 = Kurzname des Fachs (wie in der Untis-App), die App zeigt ihn am Handy
          info: [sh && "🏷 " + sh, ro && "📍 " + ro, l.code === "irregular" ? "Vertretung/Änderung" : "", txt].filter(Boolean).join("\n").slice(0, 300) || null });
      }
    }
    // Prüfungen (Schularbeiten, Tests …), so weit WebUntis sie kennt
    try {
      const ex = await get(`/api/exams?startDate=${udate(from)}&endDate=${udate(to)}&klasseId=-1&withGrades=false`);
      for (const e of ex?.data?.exams ?? []) {
        const str = (x: unknown) => typeof x === "string" ? x : (x as { name?: string; displayName?: string })?.displayName || (x as { name?: string })?.name || "";
        const t = [e.examType, str(e.subject), e.name].map(str).filter(Boolean), esh = str(e.subject);
        const rooms = (e.rooms ?? []).map(str).filter(Boolean).join(", ");
        exams.push({ person_id: person, title: ([...new Set(t)].join(" · ") || "Prüfung").slice(0, 80), day: kdate(e.examDate), start_time: utime(e.startTime), end_time: utime(e.endTime), kind: "exam",
          info: [esh && "🏷 " + esh, rooms && "📍 " + rooms, e.text].filter(Boolean).join("\n").slice(0, 300) || null });
      }
    } catch { /* manche Schulen geben die Prüfungsliste nicht frei */ }
    // Ferien und schulfreie Tage
    try {
      for (const h of (await rpc("getHolidays", {})) ?? []) {
        const s = kdate(h.startDate), e = kdate(h.endDate);
        if (e < from || s > to) continue;
        // eine Zeile pro Ferientag, info „🌴 bis …“ kennzeichnet Ferien (die App zeigt passende Symbole)
        const bis = e > s ? `🌴 bis ${+e.slice(8)}.${+e.slice(5, 7)}.` : "🌴";
        for (let d = s < from ? from : s; d <= e && d <= to; d = addDays(d, 1))
          out.push({ person_id: person, title: String(h.longName || h.name).slice(0, 80), day: d, start_time: null, end_time: null, kind: "event", info: bis });
      }
    } catch { /* egal */ }
  } finally {
    await rpc("logout", {}).catch(() => {});
  }
  // gleiche Prüfung aus Stundenplan und Prüfungsliste nur einmal
  const seen = new Set<string>();
  return exams.concat(out).filter((r) => { const k = [r.day, r.start_time, r.kind === "exam" ? "" : r.title, r.kind].join("|"); if (seen.has(k)) return false; seen.add(k); return true; })
    .filter((r) => r.day >= from && r.day <= to);
}

const addDays = (k: string, n: number) => { const d = new Date(k + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

const NETERR = /error sending request|Connection reset|connection refused|tcp connect|timed out|dns error/i;
const REGIONS = ["us-east-1", "us-west-1", "ap-southeast-1", "ca-central-1"];
async function viaOtherRegion(person: string): Promise<Record<string, unknown> | null> {
  for (const reg of REGIONS) {
    try {
      const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/webuntis?forceFunctionRegion=${reg}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ person, hop: true }), signal: AbortSignal.timeout(60000) });
      const j = await r.json().catch(() => null);
      const x = j?.[person];
      if (x && !x.fehler) return { ...x, region: reg };
      if (x?.fehler && !NETERR.test(String(x.fehler))) return x;  // echter Fehler (z. B. Schlüssel falsch), nicht weiter probieren
    } catch { /* nächste Region */ }
  }
  return null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_SECRET_KEY") || (() => { try { const k = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); return k.default || Object.values(k)[0]; } catch { return ""; } })();
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, key as string);
  let only = "", hop = false;
  try { const b = await req.json(); only = String(b?.person || ""); hop = !!b?.hop; } catch { /* leerer Aufruf vom Cron */ }

  let q = sb.from("untis_feeds").select("person_id,url");
  if (only) q = q.eq("person_id", only);
  const { data: feeds, error } = await q;
  if (error) return new Response(JSON.stringify({ fehler: error.message }), { status: 500, headers: { ...CORS, "Content-Type": "application/json" } });

  const today = local(new Date()).day, from = addDays(today, -PAST_DAYS), to = addDays(today, FUTURE_DAYS);
  const result: Record<string, unknown> = {};
  for (const f of feeds ?? []) {
    try {
      let rows: Row[];
      if (/^untis:/i.test(f.url)) rows = await mobileRows(f.person_id, f.url, from, to);
      else {
        const r = await fetch(f.url.replace(/^webcals?:\/\//i, "https://"), { headers: { "User-Agent": "Haushalt-App Kalender", Accept: "text/calendar,*/*" }, signal: AbortSignal.timeout(20000) });
        if (!r.ok) throw new Error(r.status === 401 || r.status === 403 || r.status === 404 ? `Link ungültig oder abgelaufen (${r.status})` : `WebUntis antwortet mit ${r.status}`);
        const text = await r.text();
        if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error("Der Link liefert keinen Kalender (iCal)");
        rows = toRows(f.person_id, text, from, to);
      }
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
      let msg = String((e as Error).message || e).slice(0, 200);
      // WebUntis lässt manche Rechenzentren nicht verbinden (Connection reset, seit 17.12. die EU-Regionen).
      // Dann dieselbe Funktion in einer anderen Region laufen lassen; die schreibt selbst Daten und Status.
      if (!hop && NETERR.test(msg)) {
        const r2 = await viaOtherRegion(f.person_id);
        if (r2) { result[f.person_id] = r2; continue; }
        msg = "WebUntis nimmt gerade keine Verbindung an (auch nicht aus anderen Regionen): " + msg.slice(0, 120);
      }
      await sb.from("untis_feeds").update({ last_sync: new Date().toISOString(), last_error: msg }).eq("person_id", f.person_id);
      result[f.person_id] = { fehler: msg };
    }
  }
  return new Response(JSON.stringify(result), { headers: { ...CORS, "Content-Type": "application/json" } });
});
