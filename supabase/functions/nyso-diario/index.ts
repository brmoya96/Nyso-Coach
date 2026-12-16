// nyso-diario v8
// v8: el mensaje lo escribe Gemini (plan gratis) y Claude queda de respaldo (la API de Anthropic se quedó sin créditos).
// v7: fecha de Santiago, próxima carrera y umbrales desde app_config (sincronizados desde Intervals por nyso-sync),
//     SpO2 y respiración en el bloque recovery. Sin referencias fijas a Hawaii.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { generarTexto } from '../_shared/llm.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const sb = createClient(SUPABASE_URL, SERVICE_KEY);

const DIAS  = ['domingo','lunes','martes','miércoles','jueves','viernes','sábado'];
const MESES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];

function fechaSantiago() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());
}
function fmtFecha(iso: string) {
  const [y,m,d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m-1, d));
  const dia = DIAS[dt.getUTCDay()];
  return `${dia.charAt(0).toUpperCase()+dia.slice(1)} ${d} de ${MESES[m-1]} ${y}`;
}
function diasHasta(iso: string, hoy: string) {
  return Math.round((Date.parse(iso+'T00:00:00Z') - Date.parse(hoy+'T00:00:00Z'))/86400000);
}
function fmtH(min: number|null) { return min ? `${Math.floor(min/60)}h ${Math.round(min%60)}m` : '—'; }
function rcEmoji(c: string) { return c==='verde'?'🟢':c==='amarillo'?'🟡':'🔴'; }

async function sendTelegram(token: string, chatId: string, msg: string) {
  const send = (body: Record<string,unknown>) => fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  }).then(r => r.json());
  const r = await send({ chat_id: chatId, text: msg, parse_mode: 'Markdown' });
  if (r.ok) return r;
  return send({ chat_id: chatId, text: msg }); // reintento sin Markdown si el formato falla
}

Deno.serve(async (_req) => {
  try {
    const today = fechaSantiago();

    // 1. Perfil + keys + config sincronizada
    const [{ data: perfil }, { data: cfg }] = await Promise.all([
      sb.from('perfil_atleta').select('clave,valor'),
      sb.from('app_config').select('clave,valor'),
    ]);
    const p = Object.fromEntries((perfil||[]).map((r:{clave:string,valor:string})=>[r.clave,r.valor]));
    const c = Object.fromEntries((cfg||[]).map((r:{clave:string,valor:unknown})=>[r.clave,r.valor]));
    const BOT_TOKEN     = p.telegram_bot_token;
    const CHAT_ID       = p.telegram_chat_id;
    if (!BOT_TOKEN || !CHAT_ID) throw new Error('Sin Telegram credentials');

    // 2. ¿Ya se envió hoy?
    const { data: adCheck } = await sb.from('analisis_diarios')
      .select('mensaje_telegram').eq('fecha', today).maybeSingle();
    if (adCheck?.mensaje_telegram && adCheck.mensaje_telegram.length > 50) {
      return new Response(JSON.stringify({ ok:true, skipped:true, reason:'Ya enviado hoy' }),
        { headers:{'Content-Type':'application/json'} });
    }

    // 3. Leer BD
    const [rmRes, histRes, fitRes] = await Promise.all([
      sb.from('recovery_metrics').select('*').eq('fecha', today).maybeSingle(),
      sb.from('recovery_metrics')
        .select('fecha,recovery_score,recovery_color,hrv_hoy,fc_reposo_hoy,horas_sueno')
        .order('fecha',{ascending:false}).limit(7),
      sb.from('fitness_diario').select('ctl,atl,tsb').lte('fecha', today).order('fecha',{ascending:false}).limit(1).maybeSingle()
    ]);
    const rm   = rmRes.data;
    const hist = histRes.data || [];
    const fit  = fitRes.data;

    if (!rm?.hrv_hoy || !rm?.fc_reposo_hoy) {
      return new Response(JSON.stringify({
        ok:true, skipped:true, reason:'Sin datos de hoy — esperando sync de Intervals',
        hrv_hoy: rm?.hrv_hoy, fc_reposo_hoy: rm?.fc_reposo_hoy
      }), { headers:{'Content-Type':'application/json'} });
    }

    // 4. Bloque recovery
    const hrv_b = rm.hrv_baseline       ? Number(rm.hrv_baseline)       : 39.7;
    const rhr_b = rm.fc_reposo_baseline ? Number(rm.fc_reposo_baseline) : 54.0;
    const hrv_v = Number(rm.hrv_hoy);
    const rhr_v = Number(rm.fc_reposo_hoy);
    const slp_v = rm.sleep_perf_pct ? Number(rm.sleep_perf_pct) : null;
    const hrs_v = rm.horas_sueno    ? Number(rm.horas_sueno)    : null;

    function insightHRV() {
      const d = ((hrv_v-hrv_b)/hrv_b)*100;
      if (d>=10)  return `↑ ${d.toFixed(0)}% sobre baseline. SNA muy recuperado. Día para cargar.`;
      if (d>=0)   return `En línea con baseline. Recuperación normal.`;
      if (d>=-10) return `↓ ${Math.abs(d).toFixed(0)}% bajo baseline. Bajo estrés. Máximo Z2.`;
      return `↓↓ ${Math.abs(d).toFixed(0)}% bajo baseline. SNA estresado. Descansa.`;
    }
    function insightRHR() {
      const d = rhr_v-rhr_b;
      if (d<=-3) return `${Math.abs(d).toFixed(0)} bpm bajo base. Corazón eficiente.`;
      if (d<=2)  return `Normal (±${Math.abs(d).toFixed(0)} bpm). Sin alarmas.`;
      if (d<=5)  return `+${d.toFixed(0)} bpm sobre base. Posible fatiga.`;
      return `+${d.toFixed(0)} bpm. Estrés fisiológico.`;
    }
    function insightSleep() {
      if (!slp_v) return 'Sin datos de sueño.';
      if (slp_v>=85) return 'Excelente. Recovery maximizado.';
      if (slp_v>=70) return 'Bueno. Margen en fases profundas.';
      if (slp_v>=55) return 'Regular. Acuéstate 30 min antes.';
      return 'Insuficiente. Oscuridad, 18°C, sin pantallas 1h antes.';
    }
    const extras: string[] = [];
    if (rm.spo2) extras.push(`SpO2 noche: *${Number(rm.spo2).toFixed(0)}%*`);
    if (rm.resp_rate) extras.push(`Respiración: *${Number(rm.resp_rate).toFixed(1)} rpm*`);

    const whoopBloque =
`🔵 *RECOVERY* — ${rcEmoji(rm.recovery_color||'amarillo')} *${rm.recovery_score}%*
├ HRV: *${hrv_v} ms* (base ${hrv_b.toFixed(1)} ms) → ${insightHRV()}
├ FC Reposo: *${rhr_v} bpm* (base ${rhr_b.toFixed(1)} bpm) → ${insightRHR()}
├ Sueño: *${hrs_v?hrs_v.toFixed(1)+'h':'—'}* (score ${slp_v??'—'}%) → ${insightSleep()}
${extras.length ? '├ '+extras.join(' | ')+'\n' : ''}└ Esta noche necesitas: *${fmtH(rm.sleep_need_min??null)}*`;

    const historialResumen = hist.map(h=>
      `${rcEmoji(h.recovery_color||'amarillo')} ${h.fecha?.slice(5)}: ${h.recovery_score}% | HRV ${h.hrv_hoy??'—'}ms | FC ${h.fc_reposo_hoy??'—'}bpm`
    ).join('\n');

    const ctlBloque = fit
      ? `CTL ${Number(fit.ctl).toFixed(0)} | ATL ${Number(fit.atl).toFixed(0)} | TSB ${(Number(fit.tsb)>=0?'+':'')+Number(fit.tsb).toFixed(1)}`
      : '(sin datos de forma)';

    // 5. Próxima carrera y umbrales (desde Intervals vía app_config)
    const carrera = c.proxima_carrera as {nombre:string,fecha:string,categoria:string}|null;
    const dias = carrera ? diasHasta(carrera.fecha, today) : null;
    const carreraTxt = carrera && dias!==null && dias>=0
      ? `Próxima carrera: ${carrera.nombre} (${carrera.categoria}) el ${carrera.fecha} — faltan ${dias} días`
      : 'Sin carrera en el calendario (fase de base/transición).';
    const um = (c.umbrales || {}) as Record<string, Record<string,unknown>>;
    const umTxt = [
      um.bike ? `FTP bici: ${um.bike.ftp}W | LTHR bici: ${um.bike.lthr}` : `FTP: ${p.ftp_watts}W`,
      um.run  ? `Umbral run: ${um.run.threshold_pace}/km | LTHR run: ${um.run.lthr} | Potencia umbral run: ${um.run.ftp}W` : `Umbral run: ${p.threshold_pace_run}/km`,
      `CSS: ${p.css_swim}/100m`
    ].join(' | ');

    // 6. Modelo (Gemini → Claude)
    const system =
`Eres Nyso, coach de ${p.nombre||'Benja'}, triatleta Age Group top 3 Chile, especialista en Ironman.
${umTxt}
Debilidades: run en competencia, nutrición en carrera. Discopatía operada 2017.
${carreraTxt}

Reglas mensaje Telegram:
- Máximo 380 palabras. *negrita* únicamente. NO # headers.
- Estructura: 1)fecha+estado 2)bloque RECOVERY exacto 3)forma 4)recomendación HOY(deporte+zona+duración) 5)máx 2 banderas 6)próxima carrera (solo si hay una en el calendario)`;

    const user =
`Análisis diario — ${fmtFecha(today)}

${whoopBloque}

FORMA: ${ctlBloque}

HISTORIAL 7 DÍAS:
${historialResumen}

${carreraTxt}`;

    const { texto: mensaje, modelo } = await generarTexto(p, system, user);

    // 7. Enviar Telegram y guardar
    const [tgResult] = await Promise.all([
      sendTelegram(BOT_TOKEN, CHAT_ID, mensaje),
      sb.from('analisis_diarios').upsert({
        fecha:today, hrv:hrv_v, fc_reposo:rhr_v,
        horas_sueno:hrs_v, sleep_score:slp_v,
        ctl: fit?.ctl ?? null, atl: fit?.atl ?? null, tsb: fit?.tsb ?? null,
        mensaje_telegram:mensaje, recomendacion:mensaje,
      }, { onConflict:'fecha', ignoreDuplicates:false })
    ]);

    return new Response(JSON.stringify({ ok:true, modelo, recovery_score:rm.recovery_score, recovery_color:rm.recovery_color, telegram_ok: tgResult?.ok }),
      { headers:{'Content-Type':'application/json'} });

  } catch(e) {
    return new Response(JSON.stringify({ok:false,error:String(e)}),
      { status:500, headers:{'Content-Type':'application/json'} });
  }
});
