// nyso-resumen-semanal v1 — resumen de la semana a Telegram (cron domingo 20:15 Santiago en horario de verano)
// Port de resumen_semanal.py (GitHub Actions, deshabilitado desde jul-2026). Lee las tablas que ya sincronizan
// nyso-sync / nyso-whoop / nyso-trigger en vez de pedirle todo de nuevo a Intervals.
// POST {}                 → genera, envía y guarda (una vez por semana)
// POST { dry: true }      → genera y devuelve el mensaje, sin enviar ni guardar
// POST { forzar: true }   → reenvía aunque ya exista el resumen de hoy
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { generarTexto } from '../_shared/llm.ts';

const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });

function fechaSantiago(offset = 0) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date(Date.now() + offset * 86400000));
}
const num = (v: unknown) => { const x = Number(v); return isNaN(x) ? null : x; };
const r = (v: number | null, d = 1) => v == null ? null : Math.round(v * 10 ** d) / 10 ** d;
const f = (v: unknown, d = 1, suf = '') => v == null ? 'sin datos' : `${r(Number(v), d)}${suf}`;
const delta = (v: number | null) => v == null ? 'sin datos' : `${v >= 0 ? '+' : ''}${v.toFixed(1)}`;
function deporte(tipo: string) {
  const t = (tipo || '').toLowerCase();
  if (t.includes('swim') || t.includes('pool')) return 'swim';
  if (['ride', 'bike', 'cycling', 'velo', 'gravel', 'mtb'].some((k) => t.includes(k))) return 'bike';
  if (['run', 'trail', 'treadmill'].some((k) => t.includes(k))) return 'run';
  return 'otro';
}
function semanaIso(iso: string) {
  const d = new Date(iso + 'T12:00:00Z');
  const dia = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dia + 3);
  const primerJueves = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  return 1 + Math.round(((d.getTime() - primerJueves.getTime()) / 86400000 - 3 + ((primerJueves.getUTCDay() + 6) % 7)) / 7);
}
const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

async function sendTelegram(token: string, chatId: string, msg: string) {
  const send = (body: Record<string, unknown>) => fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then((x) => x.json());
  const res = await send({ chat_id: chatId, text: msg, parse_mode: 'Markdown' });
  return res.ok ? res : send({ chat_id: chatId, text: msg });
}

Deno.serve(async (req) => {
  try {
    const body = await req.json().catch(() => ({})) as { dry?: boolean, forzar?: boolean };
    const hoy = fechaSantiago();
    const inicio = fechaSantiago(-6);

    if (!body.dry && !body.forzar) {
      const { data: ya } = await sb.from('resumenes_semanales').select('id').eq('fecha_fin', hoy).limit(1);
      if (ya?.length) return json({ ok: true, skipped: true, reason: 'Resumen de esta semana ya enviado' });
    }

    const [perfilR, cfgR, actsR, detR, fitR, recR, histR, examR] = await Promise.all([
      sb.from('perfil_atleta').select('clave,valor'),
      sb.from('app_config').select('clave,valor'),
      sb.from('actividades').select('id,fecha,nombre,tipo,duracion_min,distancia_km,tss,fc_avg,potencia_avg,potencia_np').gte('fecha', inicio).lte('fecha', hoy).order('fecha'),
      sb.from('actividades_detalle').select('id,hrz1_secs,hrz2_secs,hrz3_secs,hrz4_secs,hrz5_secs').gte('fecha', inicio).lte('fecha', hoy),
      sb.from('fitness_diario').select('fecha,ctl,atl,tsb').gte('fecha', fechaSantiago(-7)).lte('fecha', hoy).order('fecha'),
      sb.from('recovery_metrics').select('fecha,recovery_score,recovery_color').gte('fecha', inicio).lte('fecha', hoy).order('fecha'),
      sb.from('historia_atleta').select('*').order('importancia', { ascending: false }).limit(5),
      sb.from('examenes_sangre').select('*').order('fecha', { ascending: false }).limit(1),
    ]);
    const p = Object.fromEntries((perfilR.data || []).map((x: { clave: string, valor: string }) => [x.clave, x.valor]));
    const c = Object.fromEntries((cfgR.data || []).map((x: { clave: string, valor: unknown }) => [x.clave, x.valor]));
    const acts = actsR.data || [];
    const det = Object.fromEntries((detR.data || []).map((d: Record<string, number>) => [d.id, d]));

    // Volumen
    const km: Record<string, number> = { swim: 0, bike: 0, run: 0, otro: 0 };
    let minutos = 0, tss = 0;
    for (const a of acts) {
      km[deporte(a.tipo)] += Number(a.distancia_km) || 0;
      minutos += Number(a.duracion_min) || 0;
      tss += Number(a.tss) || 0;
    }

    // Carga: hace 7 días vs hoy
    const fit = fitR.data || [];
    const fIni = fit[0], fFin = fit[fit.length - 1];
    const ctlIni = num(fIni?.ctl), ctlFin = num(fFin?.ctl), atlIni = num(fIni?.atl), atlFin = num(fFin?.atl);
    const tsbFin = fFin ? r(num(fFin.tsb) ?? ((ctlFin ?? 0) - (atlFin ?? 0))) : null;
    const dCtl = ctlIni != null && ctlFin != null ? ctlFin - ctlIni : null;
    const dAtl = atlIni != null && atlFin != null ? atlFin - atlIni : null;
    const ramp = atlIni && atlFin ? r(atlFin / atlIni, 2) : null;
    const rampTxt = ramp == null ? 'sin datos' : ramp > 1.5 ? '🔴 muy alto' : ramp > 1.3 ? '🟡 elevado' : '🟢 normal';

    // Recovery
    const rec = recR.data || [];
    const scores = rec.map((x) => num(x.recovery_score)).filter((x): x is number => x != null);
    const recProm = scores.length ? r(scores.reduce((s, v) => s + v, 0) / scores.length) : null;
    const recDias = rec.filter((x) => x.recovery_score != null)
      .map((x) => `${x.fecha.slice(5)}:${x.recovery_color === 'verde' ? '🟢' : x.recovery_color === 'amarillo' ? '🟡' : '🔴'}${x.recovery_score}%`).join(' | ');

    // Zonas de FC: tiempo real por zona desde el detalle de Intervals
    const z = [0, 0, 0, 0, 0];
    for (const a of acts) {
      const d = det[a.id];
      if (!d) continue;
      [d.hrz1_secs, d.hrz2_secs, d.hrz3_secs, d.hrz4_secs, d.hrz5_secs].forEach((s, i) => { z[i] += Number(s) || 0; });
    }
    const zTot = z.reduce((s, v) => s + v, 0);
    const pctZ12 = zTot ? Math.round((z[0] + z[1]) / zTot * 100) : null;
    const zh = (s: number) => r(s / 3600);

    // Carrera y CTL objetivo
    const carrera = c.proxima_carrera as { nombre: string, fecha: string, categoria: string } | null;
    const dias = carrera ? Math.round((Date.parse(carrera.fecha + 'T00:00:00Z') - Date.parse(hoy + 'T00:00:00Z')) / 86400000) : null;
    const semanas = dias != null ? r(dias / 7) : null;
    const ctlObj = num(p.ctl_objetivo);
    const proy = dCtl != null && ctlFin != null && semanas ? r(ctlFin + dCtl * semanas) : null;
    const carreraTxt = carrera && dias != null && dias >= 0
      ? `- ${carrera.nombre} (${carrera.categoria}) el ${carrera.fecha}: ${dias} días (${semanas} semanas)\n- CTL actual: ${f(ctlFin)} | Objetivo: ${f(ctlObj)} | Déficit: ${ctlObj != null && ctlFin != null ? f(ctlObj - ctlFin) : 'sin datos'}\n- Proyección CTL al día de carrera si mantiene el delta semanal: ${f(proy)}`
      : 'Sin carrera (RACE) en el calendario de Intervals.';

    const clave = acts.length ? acts.reduce((m, a) => (Number(a.tss) || 0) > (Number(m.tss) || 0) ? a : m) : null;
    const semana = semanaIso(hoy);
    const um = c.umbrales || {};
    const ocultas = /key|token|chat_id|pin/i;
    const perfil = Object.fromEntries(Object.entries(p).filter(([k]) => !ocultas.test(k)));

    const prompt = `Todos los números ya están calculados — úsalos directamente, no los recalcules.

## MÉTRICAS DE LA SEMANA
Semana ${semana} — ${ddmm(inicio)} al ${ddmm(hoy)}

### Volumen
- Natación: ${f(km.swim, 2)} km | Ciclismo: ${f(km.bike)} km | Running: ${f(km.run)} km
- Horas totales: ${f(minutos / 60)}h | TSS total: ${Math.round(tss)}

### Carga
- CTL: ${f(ctlIni)} → ${f(ctlFin)} (delta ${delta(dCtl)})
- ATL: ${f(atlIni)} → ${f(atlFin)} (delta ${delta(dAtl)})
- TSB fin de semana: ${f(tsbFin)}
- Ramp rate (ATL fin / ATL inicio): ${f(ramp, 2)} — ${rampTxt}

### Recovery
- Promedio: ${f(recProm, 1, '%')}
- Por día: ${recDias || 'sin datos'}

### Zonas de FC (tiempo real en zona, de Intervals)
- Z1: ${zh(z[0])}h | Z2: ${zh(z[1])}h | Z3: ${zh(z[2])}h | Z4: ${zh(z[3])}h | Z5: ${zh(z[4])}h
- % Z1-Z2: ${f(pctZ12, 0, '%')} (objetivo >75%)

### Umbrales actuales (Intervals)
${JSON.stringify(um)}

### Próxima carrera
${carreraTxt}

### Sesión clave (mayor TSS)
${clave ? JSON.stringify(clave) : 'Sin actividades'}

## CONTEXTO
Actividades: ${JSON.stringify(acts)}
Perfil: ${JSON.stringify(perfil)}
Historia relevante: ${JSON.stringify(histR.data || [])}
Último examen de sangre: ${JSON.stringify(examR.data || [])}

## INSTRUCCIONES
Genera el resumen semanal para Telegram con estas secciones en este orden:
1. *Semana ${semana} — ${ddmm(inicio)} al ${ddmm(hoy)}*
2. *Volumen* — swim / bike / run en km, horas, TSS
3. *Carga* — CTL y ATL con delta, TSB, ramp rate con semáforo y qué significa en una línea
4. *Recovery* — promedio con emoji de color + fila de scores por día
5. *Sesión clave* — nombre, tipo, duración, TSS y por qué destacó
6. *Zonas* — horas por zona, % Z1-Z2 vs objetivo 75%, una línea de evaluación
7. *Próxima carrera* — días, CTL vs objetivo, proyección, semáforo. Si no hay carrera, omite la sección
8. *Top 3 insights* — uno positivo, uno a mejorar, uno de tendencia. Específicos y accionables
9. *Semana que viene* — foco concreto en 2 líneas máximo

Formato Telegram: *negrita* con un asterisco, sin # ni tablas. Máximo 500 palabras.
Después del mensaje, en una línea aparte escribe ---JSON--- y luego:
{"insights": ["positivo", "a mejorar", "tendencia"], "recomendacion_semana": "foco", "banderas": []}`;

    const system = `Eres Nyso, coach de ${p.nombre || 'Benja'}, triatleta Age Group top 3 Chile, especialista en Ironman. Tiene coach humano: tus sugerencias complementan su plan. Escribes el resumen semanal en español de Chile, directo y específico.`;
    const { texto, modelo } = await generarTexto(p, system, prompt, 4096);
    const [mensaje, meta] = texto.includes('---JSON---') ? texto.split('---JSON---') : [texto, ''];
    let insights: unknown[] = [];
    try { insights = JSON.parse(meta.trim().replace(/^```(json)?|```$/g, '').trim()).insights || []; } catch { /* sin JSON */ }

    if (body.dry) return json({ ok: true, dry: true, modelo, mensaje: mensaje.trim(), insights });

    if (!p.telegram_bot_token || !p.telegram_chat_id) throw new Error('Sin Telegram credentials');
    const tg = await sendTelegram(p.telegram_bot_token, p.telegram_chat_id, mensaje.trim());
    const { error } = await sb.from('resumenes_semanales').insert({
      fecha_inicio: inicio, fecha_fin: hoy, semana_numero: semana,
      horas_total: r(minutos / 60, 2), tss_total: Math.round(tss),
      ctl_inicio: ctlIni, ctl_fin: ctlFin, atl_inicio: atlIni, atl_fin: atlFin, tsb_fin: tsbFin,
      ramp_rate: ramp, recovery_promedio: recProm,
      km_swim: r(km.swim, 2), km_bike: r(km.bike, 2), km_run: r(km.run, 2),
      mensaje_telegram: mensaje.trim(), insights,
    });
    return json({ ok: true, modelo, telegram_ok: tg?.ok, guardado_error: error?.message ?? null });
  } catch (e) {
    return json({ ok: false, error: String(e) }, 500);
  }
});
