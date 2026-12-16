// nyso-trigger v10 — botón SYNC de la app
// v7: fitness diario desde wellness de Intervals (incluye días de descanso), fallback actividades.
// v8: detalle de actividad desde /api/v1/activity/{id}?intervals=true. Hasta 3 detalles por llamada.
// v10: intervalos desde las VUELTAS del reloj (archivo FIT original) cuando las hay; Intervals a veces
//      ignora las vueltas de un entrenamiento estructurado y detecta uno solo. Fallback: intervalos de Intervals.
// v9: guarda tiempo/distancia del resumen, todos los intervalos con distancia, Z5 de FC y splits por km
//     (trote) o cada 5 km (bici) calculados desde los streams. Re-baja detalles sin splits.
import { createClient } from 'jsr:@supabase/supabase-js@2';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const sb = createClient(SUPABASE_URL, SERVICE_KEY);
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST,GET,OPTIONS',
  'Access-Control-Allow-Headers': 'apikey,Authorization,Content-Type',
  'Content-Type': 'application/json'
};
const DETALLES_POR_LLAMADA = 3;

function fechaSantiago(offsetDias = 0) {
  const d = new Date(Date.now() + offsetDias * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(d);
}
function extractDate(a: Record<string,unknown>): string {
  const raw = String(a.start_date_local || a.date || a.start_date || '');
  if (raw.length >= 10) return raw.slice(0,10);
  return fechaSantiago();
}
const num = (v: unknown) => { const x = Number(v); return isNaN(x) ? 0 : x; };
const r2 = (v: unknown) => Math.round(num(v)*100)/100;
function paceMinKm(speedMs: unknown) {
  const v = num(speedMs); if (v <= 0) return null;
  const s = 1000 / v; let m = Math.floor(s/60), sec = Math.round(s%60);
  if (sec === 60) { m++; sec = 0; }
  return `${m}:${String(sec).padStart(2,'0')}/km`;
}

function detalleDesdeIntervals(id: string, a: Record<string, any>) {
  const pz: Record<string, number> = {};
  for (const z of (Array.isArray(a.icu_zone_times) ? a.icu_zone_times : [])) pz[String(z.id)] = num(z.secs);
  const hz: number[] = Array.isArray(a.icu_hr_zone_times) ? a.icu_hr_zone_times.map(num) : [];
  const esRun = /run/i.test(String(a.type || ''));
  const intervalos = (Array.isArray(a.icu_intervals) ? a.icu_intervals : []).map((iv: Record<string, any>) => ({
    type: iv.type,
    label: iv.label ?? null,
    duration_seconds: num(iv.elapsed_time || iv.moving_time),
    average_power: iv.average_watts ? Math.round(num(iv.average_watts)) : null,
    average_pace: esRun ? paceMinKm(iv.average_speed) : null,
    average_hr: iv.average_heartrate ? Math.round(num(iv.average_heartrate)) : null,
    intensity: iv.intensity ?? null,
    decoupling: iv.decoupling ?? null,
    distance_km: iv.distance ? Math.round(num(iv.distance)/10)/100 : null,
    max_hr: iv.max_heartrate ? Math.round(num(iv.max_heartrate)) : null,
    speed_kmh: iv.average_speed ? Math.round(num(iv.average_speed)*36)/10 : null,
    start_s: iv.start_time ?? null,
  }));
  return {
    id,
    fecha: extractDate(a),
    tipo: String(a.type || ''),
    potencia_avg: Math.round(num(a.icu_average_watts ?? a.average_watts)),
    potencia_np:  Math.round(num(a.icu_weighted_avg_watts ?? a.weighted_average_watts)),
    fc_avg:       Math.round(num(a.average_heartrate)),
    cadencia_avg: Math.round(num(a.average_cadence)),
    elevacion_m:  Math.round(num(a.total_elevation_gain)),
    calorias:     Math.round(num(a.calories)),
    intensity_factor:   r2(num(a.icu_intensity) / 100),
    variability_index:  r2(a.icu_variability_index),
    aerobic_decoupling: r2(a.decoupling),
    efficiency_factor:  r2(a.icu_efficiency_factor),
    carbs_ingested_g: Math.round(num(a.carbs_ingested)),
    carbs_used_g:     Math.round(num(a.carbs_used)),
    joules_above_ftp: Math.round(num(a.icu_joules_above_ftp)),
    z1_secs: pz.Z1||0, z2_secs: pz.Z2||0, z3_secs: pz.Z3||0,
    z4_secs: pz.Z4||0, z5_secs: pz.Z5||0, z6_secs: (pz.Z6||0)+(pz.Z7||0), ss_secs: pz.SS||0,
    hrz1_secs: hz[0]||0, hrz2_secs: hz[1]||0, hrz3_secs: hz[2]||0,
    hrz4_secs: hz[3]||0,
    hrz5_secs: hz.slice(4).reduce((s,v)=>s+v, 0),
    tiempo_s: Math.round(num(a.moving_time || a.elapsed_time)),
    distancia_km: Math.round(num(a.distance)/10)/100,
    interval_summary: JSON.stringify(a.interval_summary || []),
    intervals: JSON.stringify(intervalos),
    updated_at: new Date().toISOString()
  };
}

// Splits a distancia fija desde los streams: 1 km en trote, 5 km en bici. Natación y fuerza: [].
function calcSplits(streams: any, tipo: string) {
  const paso = /run/i.test(tipo) ? 1000 : /ride/i.test(tipo) ? 5000 : 0;
  if (!paso || !Array.isArray(streams)) return [];
  const get = (t: string) => ((streams.find((x: any) => x.type === t) || {}).data || []) as number[];
  const T = get('time'), D = get('distance'), HR = get('heartrate'), W = get('watts');
  if (!T.length || T.length !== D.length) return [];
  const out: any[] = [];
  let marca = paso, tIni = T[0], iIni = 0, dIni = 0;
  const cerrar = (i: number, tFin: number, dFin: number, parcial: boolean) => {
    const hr = HR.slice(iIni, i + 1).filter((v) => v > 0);
    const w = W.slice(iIni, i + 1).filter((v) => v > 0);
    out.push({
      n: out.length + 1,
      km: Math.round((dFin - dIni) / 10) / 100,
      s: Math.round(tFin - tIni),
      hr: hr.length ? Math.round(hr.reduce((a, b) => a + b, 0) / hr.length) : null,
      w: w.length ? Math.round(w.reduce((a, b) => a + b, 0) / w.length) : null,
      parcial,
    });
  };
  for (let i = 1; i < D.length; i++) {
    while (D[i] >= marca && D[i] > D[i - 1]) {
      const f = (marca - D[i - 1]) / (D[i] - D[i - 1]);
      const t = T[i - 1] + f * (T[i] - T[i - 1]);
      cerrar(i, t, marca, false);
      tIni = t; iIni = i; dIni = marca; marca += paso;
    }
  }
  const dFin = D[D.length - 1];
  if (dFin - dIni >= paso * 0.2) cerrar(D.length - 1, T[T.length - 1], dFin, true);
  return out;
}

// Vueltas del archivo original (FIT). Devuelve null si no hay archivo, no es FIT o tiene < 2 vueltas.
const TIPO_LAP: Record<string,string> = { active:'WORK', interval:'WORK', rest:'RECOVERY', recovery:'RECOVERY', warmup:'WARMUP', cooldown:'COOLDOWN' };
async function vueltasDesdeFit(id: string, H: Record<string,string>, esRun: boolean) {
  const r = await fetch(`https://intervals.icu/api/v1/activity/${id}/file`, { headers: H });
  if (!r.ok) return null;
  let buf = new Uint8Array(await r.arrayBuffer());
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    const ds = new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip')));
    buf = new Uint8Array(await ds.arrayBuffer());
  }
  if (String.fromCharCode(buf[8], buf[9], buf[10], buf[11]) !== '.FIT') return null;
  const mod: any = await import('npm:fit-file-parser@1.21.0');
  const FitParser = mod.default?.default || mod.default || mod;
  const parser = new FitParser({ force: true, speedUnit: 'm/s', lengthUnit: 'm', mode: 'list' });
  const data: any = await new Promise((res, rej) => parser.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), (e: any, d: any) => e ? rej(e) : res(d)));
  const laps: any[] = Array.isArray(data?.laps) ? data.laps : [];
  if (laps.length < 2) return null;
  const hayTipos = laps.some(l => l.intensity && l.intensity !== 'active');
  return laps.map((l) => {
    const seg = num(l.total_timer_time ?? l.total_elapsed_time);
    const dist = num(l.total_distance);
    const spd = num(l.enhanced_avg_speed ?? l.avg_speed) || (seg ? dist / seg : 0);
    return {
      type: hayTipos ? (TIPO_LAP[String(l.intensity)] || 'WORK') : 'LAP',
      label: null,
      duration_seconds: Math.round(seg),
      average_power: l.avg_power ? Math.round(num(l.avg_power)) : null,
      average_pace: esRun ? paceMinKm(spd) : null,
      average_hr: l.avg_heart_rate ? Math.round(num(l.avg_heart_rate)) : null,
      intensity: null,
      decoupling: null,
      distance_km: dist ? Math.round(dist / 10) / 100 : null,
      max_hr: l.max_heart_rate ? Math.round(num(l.max_heart_rate)) : null,
      speed_kmh: spd ? Math.round(spd * 36) / 10 : null,
      start_s: null,
      fuente: 'reloj',
    };
  });
}

Deno.serve(async (_req) => {
  if (_req.method === 'OPTIONS') return new Response(null, {status:204,headers:CORS});
  try {
    const today  = fechaSantiago();
    const oldest = fechaSantiago(-14);
    const {data:perfil} = await sb.from('perfil_atleta').select('clave,valor');
    const p = Object.fromEntries((perfil||[]).map((r:{clave:string,valor:string})=>[r.clave,r.valor]));
    const auth = btoa(`API_KEY:${p.intervals_api_key}`);
    const H = {'Authorization':`Basic ${auth}`,'Accept':'application/json'};

    // 1. Actividades + wellness
    const [aRes, wRes] = await Promise.all([
      fetch(`https://intervals.icu/api/v1/athlete/0/activities?oldest=${oldest}&newest=${today}&limit=50`, {headers:H}),
      fetch(`https://intervals.icu/api/v1/athlete/0/wellness?oldest=${oldest}&newest=${today}`, {headers:H}),
    ]);
    const acts: Record<string,unknown>[] = await aRes.json();
    if (!Array.isArray(acts)) throw new Error(`activities response: ${JSON.stringify(acts).slice(0,100)}`);
    const wellness: Record<string,unknown>[] = wRes.ok ? await wRes.json() : [];

    // 2. Guardar actividades
    const rows = acts.map(a => ({
      id:           String(a.id),
      fecha:        extractDate(a),
      nombre:       String(a.name || ''),
      tipo:         String(a.type || ''),
      duracion_min: Math.round(Number(a.moving_time||a.elapsed_time||0)/60) || 0,
      distancia_km: Math.round(Number(a.distance||0)/10)/100 || 0,
      potencia_avg: Number(a.icu_average_watts ?? a.average_watts)||0,
      potencia_np:  Number(a.icu_weighted_avg_watts ?? a.weighted_average_watts)||0,
      fc_avg:       Number(a.average_heartrate)||0,
      tss:          Number(a.icu_training_load)||0,
      calorias:     Number(a.calories)||0,
      pace_avg:     ''
    }));
    await sb.from('actividades').upsert(rows, {onConflict:'id'});

    // 3. Fitness por día: wellness primero, fallback actividades
    const fit: Record<string,{fecha:string,ctl:number,atl:number,tsb:number}> = {};
    if (Array.isArray(wellness)) {
      for (const w of wellness) {
        const fecha = String(w.id||'').slice(0,10);
        const ctl = Number(w.ctl), atl = Number(w.atl);
        if (fecha.length===10 && w.ctl!=null && w.atl!=null && ctl>0 && !isNaN(atl)) {
          fit[fecha] = {fecha, ctl, atl, tsb: Math.round((ctl-atl)*10)/10};
        }
      }
    }
    const byDate: Record<string,Record<string,unknown>[]> = {};
    acts.forEach(a => { const d = extractDate(a); (byDate[d] ||= []).push(a); });
    for (const [fecha,da] of Object.entries(byDate)) {
      if (fit[fecha]) continue;
      const last = [...da].reverse().find(a => Number(a.icu_ctl||0) > 0);
      if (!last) continue;
      const ctl = Number(last.icu_ctl||0), atl = Number(last.icu_atl||0);
      fit[fecha] = {fecha, ctl, atl, tsb: Math.round((ctl-atl)*10)/10};
    }
    const fitRows = Object.values(fit);
    if (fitRows.length) await sb.from('fitness_diario').upsert(fitRows, {onConflict:'fecha'});

    // 4. Detalles pendientes: no existen, quedaron vacíos, o aún sin splits (null = no procesado con v9)
    const allIds = acts.map(a => String(a.id));
    const {data:existing} = await sb.from('actividades_detalle').select('id,tipo,splits').in('id', allIds);
    const okIds = new Set((existing||[]).filter((r:any) => r.tipo && r.splits !== null).map((r:any) => r.id));
    const pendientes = allIds.filter(id => !okIds.has(id));
    let fetched = 0;
    const errores: string[] = [];
    for (const id of pendientes.slice(0, DETALLES_POR_LLAMADA)) {
      const dr = await fetch(`https://intervals.icu/api/v1/activity/${id}?intervals=true`, {headers:H});
      if (!dr.ok) { errores.push(`${id}: ${dr.status}`); continue; }
      const raw = await dr.json();
      const a = Array.isArray(raw) ? raw[0] : raw;
      if (!a || !a.type) { errores.push(`${id}: sin datos`); continue; }
      const det: any = detalleDesdeIntervals(id, a);
      det.splits = [];
      if (/run|ride|swim/i.test(String(a.type))) {
        try {
          const v = await vueltasDesdeFit(id, H, /run/i.test(String(a.type)));
          if (v) det.intervals = JSON.stringify(v);
        } catch (e) { errores.push(`${id} fit: ${e}`); }
      }
      if (/run|ride/i.test(String(a.type))) {
        try {
          const sr = await fetch(`https://intervals.icu/api/v1/activity/${id}/streams.json?types=time,distance,heartrate,watts`, {headers:H});
          if (sr.ok) det.splits = calcSplits(await sr.json(), String(a.type));
          else errores.push(`${id} streams: ${sr.status}`);
        } catch (e) { errores.push(`${id} streams: ${e}`); }
      }
      const {error} = await sb.from('actividades_detalle').upsert(det, {onConflict:'id'});
      if (error) errores.push(`${id}: ${error.message}`); else fetched++;
    }
    const remaining = Math.max(0, pendientes.length - DETALLES_POR_LLAMADA);

    return new Response(JSON.stringify({
      ok: true,
      act_rows: rows.length,
      fitness_rows: fitRows.length,
      detail_fetched: fetched > 0,
      details_fetched: fetched,
      next_pending: remaining > 0 ? pendientes[DETALLES_POR_LLAMADA] : null,
      remaining,
      errores,
      fecha: today
    }), {status:200, headers:CORS});

  } catch(e) {
    return new Response(JSON.stringify({ok:false,error:String(e)}),
      {status:500,headers:CORS});
  }
});
