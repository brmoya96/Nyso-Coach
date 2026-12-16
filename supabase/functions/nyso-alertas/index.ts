// nyso-alertas v6 — resumen post-entreno del día (cron 21:00 Santiago)
// v6: el mensaje lo escribe Gemini (plan gratis) y Claude queda de respaldo (la API de Anthropic se quedó sin créditos).
//     Se revisa el error del insert en alertas_log.
// v5: si no vienen actividades en el body, las lee de la tabla actividades (antes el cron no enviaba nada).
//     Fecha de Santiago, próxima carrera y umbrales desde app_config, log con columnas reales, sin Hawaii fijo.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { generarTexto } from '../_shared/llm.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const sb = createClient(SUPABASE_URL, SERVICE_KEY);

function fechaSantiago() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());
}
function horaSantiago() {
  return new Intl.DateTimeFormat('es-CL', { timeZone: 'America/Santiago', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
}
function diasHasta(iso: string, hoy: string) {
  return Math.round((Date.parse(iso+'T00:00:00Z') - Date.parse(hoy+'T00:00:00Z'))/86400000);
}
async function sendTelegram(token: string, chatId: string, msg: string) {
  const send = (body: Record<string,unknown>) => fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  }).then(r => r.json());
  const r = await send({ chat_id: chatId, text: msg, parse_mode: 'Markdown' });
  if (r.ok) return r;
  return send({ chat_id: chatId, text: msg });
}

Deno.serve(async (req) => {
  try {
    const today = fechaSantiago();

    const [{ data: perfil }, { data: cfg }] = await Promise.all([
      sb.from('perfil_atleta').select('clave,valor'),
      sb.from('app_config').select('clave,valor'),
    ]);
    const p = Object.fromEntries((perfil||[]).map((r:{clave:string,valor:string})=>[r.clave,r.valor]));
    const c = Object.fromEntries((cfg||[]).map((r:{clave:string,valor:unknown})=>[r.clave,r.valor]));
    const BOT_TOKEN     = p.telegram_bot_token;
    const CHAT_ID       = p.telegram_chat_id;
    if (!BOT_TOKEN || !CHAT_ID) throw new Error('Sin Telegram credentials');

    // ¿Ya se envió el post-entreno hoy?
    const { data: ya } = await sb.from('alertas_log').select('id').eq('fecha', today).eq('tipo', 'post_entreno').limit(1);
    if (ya && ya.length) {
      return new Response(JSON.stringify({ ok:true, skipped:true, reason:'Post-entreno ya enviado hoy' }),
        { headers:{'Content-Type':'application/json'} });
    }

    // Actividades: del body si vienen, si no desde la tabla
    let acts: Record<string,unknown>[] = [];
    try {
      const body = await req.json();
      if (Array.isArray(body?.activities) && body.activities.length) acts = body.activities;
    } catch { /* sin body */ }
    if (!acts.length) {
      const { data } = await sb.from('actividades')
        .select('nombre,tipo,duracion_min,distancia_km,potencia_avg,potencia_np,fc_avg,tss,calorias')
        .eq('fecha', today);
      acts = (data||[]).map(a => ({
        name: a.nombre, type: a.tipo, duration_minutes: a.duracion_min, distance_km: a.distancia_km,
        average_power: a.potencia_avg, normalized_power: a.potencia_np, average_hr: a.fc_avg,
        tss: a.tss, calories: a.calorias
      }));
    }
    if (!acts.length) {
      return new Response(JSON.stringify({ ok:true, msg:'Sin actividades hoy' }),
        { headers:{'Content-Type':'application/json'} });
    }
    const total_tss = Math.round(acts.reduce((s,a)=>s+(Number(a.tss)||0),0));

    const { data: rm } = await sb.from('recovery_metrics')
      .select('recovery_score,recovery_color,hrv_hoy,fc_reposo_hoy')
      .eq('fecha', today).maybeSingle();

    const actLines = acts.map(a => {
      const parts: string[] = [`*${a.name||a.type}*`];
      if (a.duration_minutes) parts.push(`${a.duration_minutes} min`);
      if (Number(a.distance_km)) parts.push(`${Number(a.distance_km).toFixed(1)} km`);
      if (Number(a.average_power)) parts.push(`${a.average_power}W / NP ${a.normalized_power}W`);
      if (Number(a.average_hr)) parts.push(`FC ${a.average_hr} bpm`);
      if (Number(a.tss)) parts.push(`TSS ${Math.round(Number(a.tss))}`);
      if (Number(a.calories)) parts.push(`${a.calories} kcal`);
      return parts.join(' · ');
    }).join('\n');

    const recoveryCtx = rm
      ? `Recovery: ${rm.recovery_score}% (${rm.recovery_color}) | HRV: ${rm.hrv_hoy??'—'} ms | FC reposo: ${rm.fc_reposo_hoy??'—'} bpm`
      : 'Recovery: sin dato de hoy';

    const carrera = c.proxima_carrera as {nombre:string,fecha:string,categoria:string}|null;
    const dias = carrera ? diasHasta(carrera.fecha, today) : null;
    const carreraTxt = carrera && dias!==null && dias>=0
      ? `Próxima carrera: ${carrera.nombre} en ${dias} días`
      : 'Sin carrera en el calendario.';
    const um = (c.umbrales || {}) as Record<string, Record<string,unknown>>;
    const umTxt = [
      um.bike ? `FTP bici: ${um.bike.ftp}W` : `FTP: ${p.ftp_watts}W`,
      um.run  ? `Umbral run: ${um.run.threshold_pace}/km, LTHR ${um.run.lthr}, potencia ${um.run.ftp}W` : `Umbral run: ${p.threshold_pace_run}/km`,
      `CSS: ${p.css_swim}/100m`
    ].join(' | ');

    const system =
`Eres Nyso, coach de ${p.nombre||'Benja'}, triatleta Age Group top 3 Chile, especialista en Ironman.
${umTxt}
Zonas FC bici (topes): ${JSON.stringify(um.bike?.hr_zones ?? [])} | Zonas FC run (topes): ${JSON.stringify(um.run?.hr_zones ?? [])}
Debilidades: run en competencia, nutrición en carrera. Discopatía operada 2017.

Generás la alerta post-entreno en Telegram.
- *negrita* (NO # headers)
- Máximo 280 palabras
- Tono coach directo
- Estructura: emoji+título → resumen sesiones → análisis zonas → alerta si algo preocupa → recuperación esta noche → qué esperar mañana`;

    const userMsg =
`Analiza el entrenamiento de hoy ${today}:

${actLines}

TSS total: ${total_tss}
${recoveryCtx}
${carreraTxt}`;

    const { texto: mensaje, modelo } = await generarTexto(p, system, userMsg);

    const tgResult = await sendTelegram(BOT_TOKEN, CHAT_ID, mensaje);

    const { error: logErr } = await sb.from('alertas_log').insert({
      fecha: today, hora: horaSantiago(), tipo: 'post_entreno',
      mensaje: `TSS ${total_tss} | ${acts.length} sesiones — ${mensaje.slice(0,150)}`
    });

    await sb.from('recovery_metrics').upsert({
      fecha: today,
      day_strain: Math.min(21, Math.round(total_tss/10*10)/10)
    }, { onConflict:'fecha', ignoreDuplicates:false });

    return new Response(JSON.stringify({ ok:true, modelo, actividades:acts.length, total_tss, telegram_ok: tgResult?.ok, log_error: logErr?.message ?? null }),
      { headers:{'Content-Type':'application/json'} });

  } catch(e) {
    return new Response(JSON.stringify({ok:false,error:String(e)}),
      { status:500, headers:{'Content-Type':'application/json'} });
  }
});
