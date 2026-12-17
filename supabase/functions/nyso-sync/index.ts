// nyso-sync v5 — actividades + fitness diario + próxima carrera + umbrales, todo desde Intervals
// v5: CTL/ATL/TSB desde wellness de Intervals (incluye días de descanso; fallback: actividades).
//     Guarda en app_config: proxima_carrera (calendario RACE) y umbrales (sport settings).
import { createClient } from 'jsr:@supabase/supabase-js@2';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const sb = createClient(SUPABASE_URL, SERVICE_KEY);

function fechaSantiago(offsetDias = 0) {
  const d = new Date(Date.now() + offsetDias * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(d);
}
function paceMsAMinKm(ms: unknown) {
  const v = Number(ms); if (!v || v <= 0) return null;
  const s = 1000 / v; return `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
}

Deno.serve(async (_req) => {
  try {
    const today  = fechaSantiago();
    const oldest = fechaSantiago(-14);
    const hasta  = fechaSantiago(365);
    const { data: perfil } = await sb.from('perfil_atleta').select('clave,valor');
    const p = Object.fromEntries((perfil||[]).map((r:{clave:string,valor:string})=>[r.clave,r.valor]));
    const auth = btoa(`API_KEY:${p.intervals_api_key}`);
    const headers = { 'Authorization': `Basic ${auth}`, 'Accept': 'application/json' };
    const base = 'https://intervals.icu/api/v1/athlete/0';

    const [aRes, wRes, eRes, athRes] = await Promise.all([
      fetch(`${base}/activities?oldest=${oldest}&newest=${today}&limit=50`, { headers }),
      fetch(`${base}/wellness?oldest=${oldest}&newest=${today}`, { headers }),
      fetch(`${base}/events?oldest=${today}&newest=${hasta}&category=RACE_A,RACE_B,RACE_C`, { headers }),
      fetch(`${base}`, { headers }),
    ]);
    const acts: Record<string,unknown>[] = await aRes.json();
    const wellness: Record<string,unknown>[] = await wRes.json();

    // 1. Actividades
    let actRows = 0;
    if (Array.isArray(acts) && acts.length) {
      const rows = acts.map(a => ({
        id:           String(a.id),
        fecha:        String(a.start_date_local||'').slice(0,10),
        nombre:       String(a.name||''),
        tipo:         String(a.type||''),
        duracion_min: Math.round(Number(a.moving_time||0)/60)||0,
        distancia_km: Math.round(Number(a.distance||0)/10)/100||0,
        potencia_avg: Number(a.average_watts)||0,
        potencia_np:  Number(a.weighted_average_watts)||0,
        fc_avg:       Number(a.average_heartrate)||0,
        tss:          Number(a.icu_training_load)||0,
        calorias:     Number(a.calories)||0,
        pace_avg:     ''
      }));
      await sb.from('actividades').upsert(rows, { onConflict:'id' });
      actRows = rows.length;
    }

    // 2. Fitness diario: wellness primero (todos los días), fallback actividades
    const fit: Record<string, {fecha:string,ctl:number,atl:number,tsb:number}> = {};
    if (Array.isArray(wellness)) {
      for (const w of wellness) {
        const fecha = String(w.id||'').slice(0,10);
        const ctl = Number(w.ctl), atl = Number(w.atl);
        if (fecha.length===10 && w.ctl!=null && w.atl!=null && ctl>0 && !isNaN(atl)) {
          fit[fecha] = { fecha, ctl, atl, tsb: Math.round((ctl-atl)*10)/10 };
        }
      }
    }
    if (Array.isArray(acts)) {
      const byDate: Record<string, Record<string,unknown>[]> = {};
      acts.forEach(a => { const d = String(a.start_date_local||'').slice(0,10); (byDate[d] ||= []).push(a); });
      for (const [fecha, dayActs] of Object.entries(byDate)) {
        if (fit[fecha]) continue;
        const last = [...dayActs].reverse().find(a => Number(a.icu_ctl||0) > 0);
        if (!last) continue;
        const ctl = Number(last.icu_ctl), atl = Number(last.icu_atl||0);
        fit[fecha] = { fecha, ctl, atl, tsb: Math.round((ctl-atl)*10)/10 };
      }
    }
    const fitRows = Object.values(fit);
    if (fitRows.length) await sb.from('fitness_diario').upsert(fitRows, { onConflict:'fecha' });

    // 3. Próxima carrera (calendario RACE de Intervals)
    let proxima: Record<string,unknown>|null = null;
    if (eRes.ok) {
      const evs: Record<string,unknown>[] = await eRes.json();
      const races = (Array.isArray(evs)?evs:[])
        .filter(e => String(e.category||'').toUpperCase().startsWith('RACE'))
        .sort((a,b) => String(a.start_date_local).localeCompare(String(b.start_date_local)));
      if (races.length) {
        const r = races[0];
        proxima = { nombre: String(r.name||'Carrera'), fecha: String(r.start_date_local).slice(0,10), categoria: String(r.category) };
      }
    }
    await sb.from('app_config').upsert({ clave:'proxima_carrera', valor: proxima, updated_at: new Date().toISOString() }, { onConflict:'clave' });

    // 4. Umbrales actuales (sport settings de Intervals)
    if (athRes.ok) {
      const ath = await athRes.json();
      const um: Record<string,unknown> = {};
      for (const s of (ath.sportSettings||[]) as Record<string,unknown>[]) {
        const tipos = ((s.types||[]) as string[]).map(t=>t.toLowerCase());
        const dep = tipos.some(t=>t.includes('run')) ? 'run' : tipos.some(t=>t.includes('ride')) ? 'bike' : tipos.some(t=>t.includes('swim')) ? 'swim' : null;
        if (!dep || um[dep]) continue;
        um[dep] = {
          ftp: s.ftp ?? null, lthr: s.lthr ?? null, max_hr: s.max_hr ?? null,
          threshold_pace: dep==='run' ? paceMsAMinKm(s.threshold_pace) : (s.threshold_pace ?? null),
          hr_zones: s.hr_zones ?? [], power_zones: s.power_zones ?? []
        };
      }
      if (Object.keys(um).length) {
        await sb.from('app_config').upsert({ clave:'umbrales', valor: um, updated_at: new Date().toISOString() }, { onConflict:'clave' });
      }
    }

    return new Response(JSON.stringify({
      ok: true, act_rows: actRows, fitness_rows: fitRows.length,
      proxima_carrera: proxima, fecha: today
    }), { headers: {'Content-Type':'application/json'} });

  } catch(e) {
    return new Response(JSON.stringify({ok:false,error:String(e)}),
      { status:500, headers:{'Content-Type':'application/json'} });
  }
});
