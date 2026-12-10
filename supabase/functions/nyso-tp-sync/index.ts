// nyso-tp-sync v4 — copia los entrenamientos planificados de TrainingPeaks a Intervals.icu
//
// TrainingPeaks no tiene API pública para atletas. Esta función usa la cookie de sesión
// del navegador (Production_tpAuth), la cambia por un token y lee el calendario.
// Es acceso NO oficial: puede dejar de funcionar si TrainingPeaks cambia su API.
//
// Credenciales (NUNCA en el repo):
//   - TP_AUTH_COOKIE: secreto de Supabase (Edge Functions > Secrets). Valor de la cookie
//     Production_tpAuth de trainingpeaks.com. Vence si cierras sesión en TP.
//   - API key de Intervals: se lee de perfil_atleta (igual que nyso-sync).
//
// Qué hace en cada corrida (ventana: hoy .. hoy+TP_DIAS, por defecto 21):
//   1. Lee los entrenos NO completados de TP.
//   2. Los convierte en eventos WORKOUT de Intervals. La estructura de TP se escribe
//      como texto en formato de Intervals (líneas "- 10m 174-206w"), que Intervals
//      convierte en un entreno estructurado (sirve para Garmin/Zwift).
//   3. Upsert por external_id "tp:<workoutId>" (mover un entreno en TP lo mueve aquí).
//   4. Si ya existe un entreno creado por otra vía el mismo día con el mismo nombre, lo
//      actualiza en vez de duplicarlo (sin external_id: Intervals solo deja cambiarlo a la
//      app que creó el evento, así que se vuelve a emparejar por nombre en cada corrida).
//   5. Borra SOLO eventos futuros creados por esta función cuyo entreno ya no está en TP.
//   6. Guarda el resultado en app_config (clave 'tp_sync') para ver si la cookie venció.
//   7. Si la cookie venció, avisa por Telegram (máximo una vez al día, vía alertas_log).
//
// Parámetros opcionales (query string): ?dias=21&dry=1
import { createClient } from 'jsr:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const sb = createClient(SUPABASE_URL, SERVICE_KEY);

const TP = 'https://tpapi.trainingpeaks.com';
const ICU = 'https://intervals.icu/api/v1/athlete/0';
const EXT = 'tp:';

type J = Record<string, any>;

function fechaSantiago(offsetDias = 0) {
  const d = new Date(Date.now() + offsetDias * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(d);
}

// ---------- TrainingPeaks ----------
class TPAuthError extends Error {}

async function tpToken(cookie: string): Promise<string> {
  const r = await fetch(`${TP}/users/v3/token`, {
    headers: { Cookie: `Production_tpAuth=${cookie}`, Accept: 'application/json' },
  });
  if (r.status === 401 || r.status === 403) throw new TPAuthError('Cookie de TrainingPeaks vencida o inválida');
  if (!r.ok) throw new Error(`TP token HTTP ${r.status}`);
  const body = await r.json();
  const tok = body?.token?.access_token;
  if (!tok) throw new TPAuthError('Respuesta de token de TP inesperada');
  return tok;
}

async function tpGet(token: string, path: string): Promise<any> {
  const r = await fetch(`${TP}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (r.status === 401) throw new TPAuthError('TP respondió 401');
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`TP GET ${path} HTTP ${r.status}`);
  return r.json();
}

async function tpAthleteId(token: string): Promise<number> {
  const data = await tpGet(token, '/users/v3/user');
  const u = data?.user ?? data;
  const athletes: J[] = u?.athletes ?? [];
  const mine = athletes.find(a => a.coachedBy === u?.personId && (a.lastName || '').toLowerCase() === (u?.lastName || '').toLowerCase());
  const id = mine?.athleteId ?? athletes[0]?.athleteId ?? u?.personId;
  if (!id) throw new Error('No pude obtener el athleteId de TP');
  return Number(id);
}

type Umbrales = { ftp?: number; lthr?: number; runV?: number; swimV?: number };

async function tpUmbrales(token: string, athleteId: number): Promise<Umbrales> {
  const s = await tpGet(token, `/fitness/v1/athletes/${athleteId}/settings`);
  if (!s) return {};
  const pick = (arr: J[] | undefined, wt: (n: any) => boolean) => {
    const z = (arr || []).find(z => wt(z.workoutTypeId) && Number(z.threshold) > 0);
    return z ? Number(z.threshold) : undefined;
  };
  const base = (n: any) => n === 0 || n == null;
  return {
    ftp: pick(s.powerZones, base),
    lthr: pick(s.heartRateZones, base),
    runV: pick(s.speedZones, base),
    swimV: pick(s.speedZones, n => n === 1),
  };
}

// ---------- Mapeo de deporte ----------
const SUB: Record<number, string> = {
  1: 'Swim', 2: 'Swim', 3: 'Ride', 4: 'Ride', 5: 'Ride', 6: 'VirtualRide', 7: 'Ride', 8: 'Ride', 9: 'Ride',
  47: 'Ride', 49: 'VirtualRide', 10: 'Run', 11: 'Run', 12: 'Run', 13: 'VirtualRun', 50: 'VirtualRun',
  41: 'Hike', 42: 'Walk', 43: 'Hike', 14: 'MountainBikeRide', 15: 'MountainBikeRide', 16: 'MountainBikeRide',
  17: 'MountainBikeRide', 18: 'MountainBikeRide', 19: 'MountainBikeRide', 39: 'Rowing', 51: 'Rowing',
};
const PARENT: Record<number, string> = {
  1: 'Swim', 2: 'Ride', 3: 'Run', 4: 'Workout', 5: 'Workout', 8: 'MountainBikeRide', 9: 'WeightTraining',
  11: 'NordicSki', 12: 'Rowing', 13: 'Walk', 29: 'WeightTraining', 100: 'Workout',
};
function tipoIcu(w: J): string {
  return SUB[w.workoutSubTypeId] ?? PARENT[w.workoutTypeValueId] ?? 'Workout';
}
// 7 = Day Off, 10 = Custom (notas), 6 = Race
function categoria(w: J): 'WORKOUT' | 'NOTE' | 'RACE_A' {
  if (w.workoutTypeValueId === 6) return 'RACE_A';
  if (w.workoutTypeValueId === 7) return 'NOTE';
  if (w.workoutTypeValueId === 10 && !w.structure && !w.totalTimePlanned) return 'NOTE';
  return 'WORKOUT';
}

// ---------- Estructura TP -> texto de Intervals ----------
function dur(len: J | undefined): string | null {
  if (!len || len.value == null) return null;
  const v = Number(len.value);
  switch (String(len.unit || '').toLowerCase()) {
    case 'second': return v % 60 === 0 && v >= 60 ? `${v / 60}m` : `${Math.round(v)}s`;
    case 'minute': return Number.isInteger(v) ? `${v}m` : `${Math.round(v * 60)}s`;
    case 'hour': return `${Math.round(v * 60)}m`;
    case 'meter': case 'metre': return v >= 1000 ? `${v / 1000}km` : `${Math.round(v)}mtrs`;
    case 'kilometer': case 'kilometre': return `${v}km`;
    case 'mile': return `${Math.round(v * 1.609344 * 100) / 100}km`;
    default: return null;
  }
}

function pace(secs: number, swim: boolean) {
  const s = Math.round(secs);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}${swim ? '/100m' : '/km'}`;
}

function objetivo(t: J | undefined, metric: string, tipo: string, u: Umbrales): string {
  if (!t) return '';
  const lo = t.minValue != null ? Number(t.minValue) : null;
  const hi = t.maxValue != null ? Number(t.maxValue) : null;
  if (lo == null && hi == null) return '';
  const rango = (a: number | null, b: number | null, f: (n: number) => string) =>
    a != null && b != null && a !== b ? `${f(a)}-${f(b)}` : f((a ?? b)!);
  const m = metric.toLowerCase();
  const bici = ['Ride', 'VirtualRide', 'MountainBikeRide'].includes(tipo);
  if (m === 'percentofftp' && bici) {
    if (u.ftp) return rango(lo, hi, n => `${Math.round(n * u.ftp! / 100)}`) + 'w';
    return rango(lo, hi, n => `${Math.round(n)}`) + '%';
  }
  if (m === 'watts' || m === 'power') return rango(lo, hi, n => `${Math.round(n)}`) + 'w';
  if (m === 'percentofthresholdhr') {
    if (u.lthr) return rango(lo, hi, n => `${Math.round(n * u.lthr! / 100)}`) + 'bpm';
    return rango(lo, hi, n => `${Math.round(n)}`) + '% LTHR';
  }
  if (m === 'percentofmaxhr') return rango(lo, hi, n => `${Math.round(n)}`) + '% HR';
  if (m === 'heartrate' || m === 'bpm') return rango(lo, hi, n => `${Math.round(n)}`) + 'bpm';
  if (m === 'percentofthresholdpace' || (m === 'percentofftp' && !bici)) {
    const swim = tipo === 'Swim';
    const v = swim ? u.swimV : u.runV;
    if (v) {
      const d = swim ? 100 : 1000;
      // % alto = más rápido = menos segundos
      const lento = lo != null ? d / (v * lo / 100) : null;
      const rapido = hi != null ? d / (v * hi / 100) : null;
      // Recuperaciones con % muy bajo darían ritmos absurdos (p.ej. 34:00/km): sin objetivo.
      const max = swim ? 300 : 1200;
      if ((lento ?? rapido)! > max) return '';
      const sufijo = swim ? '/100m' : '/km';
      const mmss = (x: number) => pace(x, swim).replace(sufijo, '');
      if (lento != null && rapido != null && lento !== rapido) return `${mmss(lento)}-${mmss(rapido)}${sufijo} Pace`;
      return `${pace((lento ?? rapido)!, swim)} Pace`;
    }
    return rango(lo, hi, n => `${Math.round(n)}`) + '% Pace';
  }
  return '';
}

const CLASE: Record<string, string> = { warmup: 'Calentamiento', cooldown: 'Vuelta a la calma', rest: 'Recuperación', recovery: 'Recuperación' };

function paso(st: J, metric: string, tipo: string, u: Umbrales): string | null {
  const d = dur(st.length);
  if (!d) return null;
  let nombre = (st.name || '').trim();
  const generico: Record<string, string> = { active: '', hard: '', rest: 'Recuperación', recover: 'Recuperación', recovery: 'Recuperación', easy: 'Suave', 'warm up': 'Calentamiento', 'cool down': 'Vuelta a la calma' };
  if (!nombre || nombre.toLowerCase() in generico) {
    nombre = CLASE[String(st.intensityClass || '').toLowerCase()] ?? generico[nombre.toLowerCase()] ?? '';
  }
  // Intervals toma como texto lo que va antes de la duración; evitamos números sueltos en el nombre.
  nombre = nombre.replace(/[-\n]/g, ' ').trim();
  const obj = objetivo(st.targets?.[0], metric, tipo, u);
  return `- ${nombre ? nombre + ' ' : ''}${d}${obj ? ' ' + obj : ''}`;
}

function estructuraTexto(structure: J | null | undefined, tipo: string, u: Umbrales): string {
  const bloques: J[] = structure?.structure ?? [];
  if (!bloques.length) return '';
  const metric = String(structure?.primaryIntensityMetric || '');
  const out: string[] = [];
  for (const b of bloques) {
    const reps = String(b.length?.unit || '').toLowerCase() === 'repetition' ? Number(b.length.value || 1) : 1;
    const pasos = (b.steps || []).map((s: J) => paso(s, metric, tipo, u)).filter(Boolean) as string[];
    if (!pasos.length) continue;
    out.push(reps > 1 ? `${reps}x\n${pasos.join('\n')}` : pasos.join('\n'));
  }
  return out.join('\n\n');
}

function evento(w: J, u: Umbrales): J {
  const cat = categoria(w);
  const tipo = tipoIcu(w);
  const dia = String(w.workoutDay).slice(0, 10);
  const hora = typeof w.startTimePlanned === 'string' && w.startTimePlanned.length >= 16
    ? w.startTimePlanned.slice(11, 19) : '00:00:00';
  const partes: string[] = [];
  if (w.description?.trim()) partes.push(w.description.trim());
  if (w.coachComments?.trim()) partes.push(`Coach: ${w.coachComments.trim()}`);
  if (cat === 'WORKOUT') {
    const est = estructuraTexto(w.structure, tipo, u);
    if (est) partes.push(est);
  }
  const ev: J = {
    category: cat,
    start_date_local: `${dia}T${hora}`,
    name: (w.title || '').trim() || (cat === 'NOTE' ? 'Descanso' : tipo),
    description: partes.join('\n\n'),
    external_id: `${EXT}${w.workoutId}`,
  };
  if (cat !== 'NOTE') ev.type = tipo;
  if (cat === 'WORKOUT') {
    if (w.totalTimePlanned) ev.moving_time = Math.round(Number(w.totalTimePlanned) * 3600);
    if (w.tssPlanned) ev.icu_training_load = Math.round(Number(w.tssPlanned));
    if (w.distancePlanned) ev.distance = Math.round(Number(w.distancePlanned));
  }
  if (cat === 'NOTE') ev.end_date_local = `${dia}T00:00:00`;
  return ev;
}

// ---------- Intervals ----------
async function icu(path: string, auth: string, init: RequestInit = {}) {
  const r = await fetch(`${ICU}${path}`, {
    ...init,
    headers: { Authorization: `Basic ${auth}`, Accept: 'application/json', 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  if (!r.ok) throw new Error(`Intervals ${init.method || 'GET'} ${path} HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const txt = await r.text();
  return txt ? JSON.parse(txt) : null;
}

const norm = (s: unknown) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
// TP casi nunca trae hora: si el evento ya existe en Intervals, conservamos su hora.
function conservarHora(ev: J, existente: J | undefined) {
  if (existente && ev.start_date_local.endsWith('T00:00:00')) {
    const h = String(existente.start_date_local || '').slice(11, 19);
    if (h) ev.start_date_local = ev.start_date_local.slice(0, 11) + h;
  }
}

async function avisarCookieVencida(p: J) {
  if (!p.telegram_bot_token || !p.telegram_chat_id) return;
  const hoy = fechaSantiago();
  const { data: ya } = await sb.from('alertas_log').select('id').eq('fecha', hoy).eq('tipo', 'tp_cookie').limit(1);
  if (ya && ya.length) return;
  const texto = 'TrainingPeaks: la cookie venció y no puedo copiar los entrenos a Intervals.\n\n' +
    '1. Entra a trainingpeaks.com en Chrome.\n' +
    '2. F12 > Application > Cookies > trainingpeaks.com > copia el Value de Production_tpAuth.\n' +
    '3. Pégalo en el secreto TP_AUTH_COOKIE: https://supabase.com/dashboard/project/ooziprpnyoorifmemser/functions/secrets';
  await fetch(`https://api.telegram.org/bot${p.telegram_bot_token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: p.telegram_chat_id, text: texto, disable_web_page_preview: true }),
  });
  const hora = new Intl.DateTimeFormat('es-CL', { timeZone: 'America/Santiago', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
  await sb.from('alertas_log').insert({ fecha: hoy, hora, tipo: 'tp_cookie', mensaje: 'Cookie de TrainingPeaks vencida' });
}

async function guardarEstado(valor: J) {
  await sb.from('app_config').upsert({ clave: 'tp_sync', valor, updated_at: new Date().toISOString() }, { onConflict: 'clave' });
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const dias = Math.min(Math.max(Number(url.searchParams.get('dias') || Deno.env.get('TP_DIAS') || 21), 1), 60);
  const dry = url.searchParams.get('dry') === '1';
  const hoy = fechaSantiago();
  const hasta = fechaSantiago(dias);
  let p: J = {};
  try {
    const { data: perfil } = await sb.from('perfil_atleta').select('clave,valor');
    p = Object.fromEntries((perfil || []).map((r: { clave: string; valor: string }) => [r.clave, r.valor]));
    const cookie = Deno.env.get('TP_AUTH_COOKIE');
    if (!cookie) throw new TPAuthError('Falta el secreto TP_AUTH_COOKIE en Supabase');
    if (!p.intervals_api_key) throw new Error('Falta intervals_api_key en perfil_atleta');
    const auth = btoa(`API_KEY:${p.intervals_api_key}`);

    // 1. TrainingPeaks
    const token = await tpToken(cookie);
    const athleteId = await tpAthleteId(token);
    const u = await tpUmbrales(token, athleteId);
    const raw = await tpGet(token, `/fitness/v6/athletes/${athleteId}/workouts/${hoy}/${hasta}`);
    const lista: J[] = Array.isArray(raw) ? raw : (raw?.workouts ?? []);
    const planificados = lista.filter(w => w.completed !== true && !w.totalTime);
    const eventos = planificados.map(w => evento(w, u));

    // 2. Intervals: eventos existentes en la ventana
    const existentes: J[] = await icu(`/events?oldest=${hoy}&newest=${hasta}`, auth) || [];
    const nuestros = new Map(existentes.filter(e => String(e.external_id || '').startsWith(EXT)).map(e => [e.external_id, e]));
    const manuales = existentes.filter(e => !String(e.external_id || '').startsWith(EXT));

    const crear: J[] = [];
    const errores: string[] = [];
    const adoptar: { id: number; ev: J }[] = [];
    for (const ev of eventos) {
      if (nuestros.has(ev.external_id)) { conservarHora(ev, nuestros.get(ev.external_id)); crear.push(ev); continue; } // upsert lo actualiza
      const dia = ev.start_date_local.slice(0, 10);
      const gemelo = manuales.find(m => String(m.start_date_local).slice(0, 10) === dia && norm(m.name) === norm(ev.name) && m.category === ev.category);
      if (gemelo) { conservarHora(ev, gemelo); adoptar.push({ id: gemelo.id, ev }); manuales.splice(manuales.indexOf(gemelo), 1); }
      else crear.push(ev);
    }
    const vigentes = new Set(eventos.map(e => e.external_id));
    const borrar = [...nuestros.values()].filter(e => !vigentes.has(e.external_id) && String(e.start_date_local).slice(0, 10) >= hoy);

    if (!dry) {
      if (crear.length) await icu('/events/bulk?upsert=true', auth, { method: 'POST', body: JSON.stringify(crear) });
      for (const a of adoptar) {
        const { external_id: _x, ...sinExt } = a.ev;
        try { await icu(`/events/${a.id}`, auth, { method: 'PUT', body: JSON.stringify(sinExt) }); }
        catch (e) { errores.push(String((e as Error).message || e)); }
      }
      for (const b of borrar) await icu(`/events/${b.id}`, auth, { method: 'DELETE' });
    }

    const res = {
      ok: errores.length === 0, dry, fecha: new Date().toISOString(), ventana: [hoy, hasta],
      tp_entrenos: planificados.length, upsert: crear.length, adoptados: adoptar.length, borrados: borrar.length,
      errores, umbrales_tp: { ftp: u.ftp ?? null, lthr: u.lthr ?? null },
      ...(dry ? { preview: eventos.map(e => ({ dia: e.start_date_local, name: e.name, type: e.type, description: e.description })) } : {}),
    };
    if (!dry) await guardarEstado({ ok: res.ok, fecha: res.fecha, tp_entrenos: res.tp_entrenos, upsert: res.upsert, adoptados: res.adoptados, borrados: res.borrados, errores });
    return new Response(JSON.stringify(res), { headers: { 'Content-Type': 'application/json' } });
  } catch (e) {
    const cookieVencida = e instanceof TPAuthError;
    const err = { ok: false, cookie_vencida: cookieVencida, error: String((e as Error).message || e), fecha: new Date().toISOString() };
    if (!dry) await guardarEstado(err).catch(() => {});
    if (!dry && cookieVencida) await avisarCookieVencida(p).catch(() => {});
    return new Response(JSON.stringify(err), { status: cookieVencida ? 401 : 500, headers: { 'Content-Type': 'application/json' } });
  }
});
