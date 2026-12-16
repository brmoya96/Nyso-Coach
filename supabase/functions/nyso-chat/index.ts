// nyso-chat v4 — coach conversacional de la app Nyso (reintentos ante saturación de Gemini)
// v4: modelos de Gemini reordenados y timeout de 40 s por llamada.
// v4: bloqueo tras 20 PIN incorrectos en 15 min (tabla auth_fallos, compartida con nyso-datos y nyso-registro).
// POST { pin, accion: 'historial' | 'enviar' | 'borrar', mensaje? }
// Lee los datos del atleta en Supabase (sincronizados desde Intervals) y responde con Gemini (plan gratis).
// Si hay gemini_api_key en perfil_atleta usa Gemini; si no responde, cae a Anthropic (si tiene créditos).
import { createClient } from 'jsr:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const sb = createClient(SUPABASE_URL, SERVICE_KEY);

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST,OPTIONS',
  'Access-Control-Allow-Headers': 'apikey,Authorization,Content-Type',
  'Content-Type': 'application/json'
};
const MAX_MSG_DIA = 60;
// Modelos gratuitos de Gemini en orden de preferencia (si uno está saturado o en su límite, prueba el siguiente)
// gemini-3.8-flash quedó al final: en dic-2026 se colgaba >60 s incluso con prompts mínimos.
const GEMINI_MODELOS = ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash'];
const CLAUDE_MODELO = 'claude-sonnet-4-6';

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: CORS });
function fechaSantiago(offset = 0) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date(Date.now() + offset*86400000));
}
function diaSemana(iso: string) {
  const [y,m,d] = iso.split('-').map(Number);
  return ['dom','lun','mar','mié','jue','vie','sáb'][new Date(Date.UTC(y,m-1,d)).getUTCDay()];
}
const r1 = (v: unknown) => v==null || isNaN(Number(v)) ? '—' : String(Math.round(Number(v)*10)/10);

async function contexto(p: Record<string,string>) {
  const hoy = fechaSantiago();
  const desde14 = fechaSantiago(-14), desde28 = fechaSantiago(-28);
  const [rec, fit, acts, det, cfg, exam, tests] = await Promise.all([
    sb.from('recovery_metrics').select('fecha,recovery_score,recovery_color,hrv_hoy,hrv_baseline,fc_reposo_hoy,fc_reposo_baseline,horas_sueno,sleep_perf_pct,spo2,resp_rate,day_strain').gte('fecha', desde14).order('fecha'),
    sb.from('fitness_diario').select('fecha,ctl,atl,tsb').gte('fecha', desde28).order('fecha'),
    sb.from('actividades').select('fecha,tipo,nombre,duracion_min,distancia_km,tss,fc_avg,potencia_avg,potencia_np').gte('fecha', desde14).order('fecha'),
    sb.from('actividades_detalle').select('fecha,tipo,intensity_factor,aerobic_decoupling,carbs_ingested_g,carbs_used_g,hrz1_secs,hrz2_secs,hrz3_secs,hrz4_secs').gte('fecha', fechaSantiago(-7)).order('fecha'),
    sb.from('app_config').select('clave,valor'),
    sb.from('examenes_sangre').select('fecha,hemoglobina,ferritina,vitamina_d,testosterona_total,cortisol,ck_total,notas').order('fecha',{ascending:false}).limit(1),
    sb.from('tests_rendimiento').select('fecha,tipo,deporte,valor,unidad,notas').order('fecha',{ascending:false}).limit(5),
  ]);
  const c = Object.fromEntries((cfg.data||[]).map((r:{clave:string,valor:unknown})=>[r.clave,r.valor]));
  const race = c.proxima_carrera as {nombre:string,fecha:string,categoria:string}|null;
  const ocultas = /key|token|chat_id|pin/i;
  const perfil = Object.entries(p).filter(([k])=>!ocultas.test(k))
    .filter(([k])=>!/^(gran_objetivo|objetivo_principal|proximo_examen)/.test(k)) // objetivos antiguos (Kona 2026 ya pasó)
    .map(([k,v])=>`${k}: ${v}`).join('\n');

  const recTxt = (rec.data||[]).map(r=>`${r.fecha} ${diaSemana(r.fecha)} | Rec ${r.recovery_score}% ${r.recovery_color} | HRV ${r.hrv_hoy} (base ${r1(r.hrv_baseline)}) | FCrep ${r.fc_reposo_hoy} (base ${r1(r.fc_reposo_baseline)}) | Sueño ${r1(r.horas_sueno)}h score ${r.sleep_perf_pct??'—'}${r.spo2?` | SpO2 ${r.spo2}`:''}${r.resp_rate?` | Resp ${r.resp_rate}`:''}`).join('\n');
  const fitTxt = (fit.data||[]).map(f=>`${f.fecha} CTL ${r1(f.ctl)} ATL ${r1(f.atl)} TSB ${r1(f.tsb)}`).join('\n');
  const actTxt = (acts.data||[]).map(a=>`${a.fecha} ${diaSemana(a.fecha)} | ${a.tipo} "${a.nombre}" | ${a.duracion_min}min${Number(a.distancia_km)?` ${a.distancia_km}km`:''} | TSS ${a.tss} | FC ${a.fc_avg||'—'}${a.potencia_avg?` | ${a.potencia_avg}W NP ${a.potencia_np}W`:''}`).join('\n');
  const detTxt = (det.data||[]).map(d=>`${d.fecha} ${d.tipo} | IF ${d.intensity_factor} | desacople ${d.aerobic_decoupling}% | carbs ${d.carbs_ingested_g}/${d.carbs_used_g}g | FC Z1-4 min: ${[d.hrz1_secs,d.hrz2_secs,d.hrz3_secs,d.hrz4_secs].map(s=>Math.round((s||0)/60)).join('/')}`).join('\n');

  return `HOY: ${hoy} (${diaSemana(hoy)}), hora Santiago.

PRÓXIMA CARRERA: ${race ? `${race.nombre} (${race.categoria}) el ${race.fecha}` : 'ninguna cargada en el calendario de Intervals'}

UMBRALES ACTUALES (Intervals): ${JSON.stringify(c.umbrales ?? {})}

PERFIL DEL ATLETA:
${perfil}

RECOVERY ÚLTIMOS 14 DÍAS:
${recTxt || 'sin datos'}

CARGA (CTL/ATL/TSB) ÚLTIMOS 28 DÍAS:
${fitTxt || 'sin datos'}

ENTRENOS ÚLTIMOS 14 DÍAS:
${actTxt || 'sin datos'}

DETALLE ENTRENOS ÚLTIMOS 7 DÍAS:
${detTxt || 'sin datos'}

ÚLTIMO EXAMEN DE SANGRE: ${JSON.stringify((exam.data||[])[0] ?? null)}
TESTS DE RENDIMIENTO RECIENTES: ${JSON.stringify(tests.data ?? [])}`;
}

const SYSTEM = (nombre: string, ctx: string) => `Eres Nyso, el coach personal de ${nombre}, triatleta Age Group top 3 Chile especialista en Ironman. Hablas en español de Chile, cercano y directo, como un buen entrenador — no como un informe.

CÓMO RESPONDES
- Corto: 2 a 6 frases por defecto. Más largo solo si te piden un análisis o un plan.
- Siempre con sus números reales (abajo). Compara contra su baseline, no contra promedios genéricos.
- Si te pregunta si entrenar hoy, cómo está o qué hacer: parte con un veredicto en una línea — 🟢 ENTRENA FUERTE, 🟡 SUAVE / Z2, o 🔴 DESCANSA — y después 1-3 razones con datos y una sesión concreta (deporte, zona, duración).
- Usa **negrita** solo para lo clave. Sin títulos (#) ni tablas.
- Si un dato falta o está desactualizado, dilo en vez de inventarlo.
- Tiene coach humano: tus sugerencias complementan su plan, no lo reemplazan. Si algo choca con el plan del coach, dilo.
- No diagnosticas. Si ves señales de enfermedad o lesión (FC reposo muy alta varios días, HRV desplomado, dolor), recomienda parar y consultar a un profesional.

DATOS DEL ATLETA (actualizados desde Intervals.icu / Garmin):
${ctx}`;

type Msg = { role: 'user'|'assistant', content: string };

async function llamarGemini(key: string, system: string, messages: Msg[]): Promise<{texto?: string, error?: string, saturado?: boolean}> {
  const contents = messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
  const errores: string[] = [];
  let saturados = 0;
  for (const modelo of GEMINI_MODELOS) {
    // Hasta 2 intentos por modelo si Google responde saturado (503) o límite por minuto (429)
    for (let intento = 0; intento < 2; intento++) {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents,
          generationConfig: { maxOutputTokens: 2048, temperature: 0.6 }
        }),
        signal: AbortSignal.timeout(40000),
      }).catch((e) => ({ ok: false, status: 0, json: async () => ({ error: { message: `timeout/red: ${e}` } }) }) as unknown as Response);
      const d = await res.json().catch(() => ({}));
      const texto = (d?.candidates?.[0]?.content?.parts || []).map((p: {text?: string}) => p.text || '').join('').trim();
      if (res.ok && texto) return { texto };
      const err = `${modelo}: ${res.status} ${String(d?.error?.message || d?.candidates?.[0]?.finishReason || 'sin texto').slice(0,140)}`;
      console.log('gemini fallo', err);
      if (res.status === 503 || res.status === 429) {
        if (intento === 0) { await new Promise(r => setTimeout(r, 2000)); continue; }
        saturados++;
      }
      errores.push(err);
      // Key inválida → no tiene sentido probar otros modelos
      if (res.status === 401 || res.status === 403 || (res.status === 400 && /API key/i.test(err))) return { error: err };
      break;
    }
  }
  return { error: errores.join(' | '), saturado: saturados > 0 && saturados >= errores.length - 1 };
}

async function llamarClaude(key: string, system: string, messages: Msg[]): Promise<{texto?: string, error?: string}> {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method:'POST',
    headers:{ 'Content-Type':'application/json', 'x-api-key':key, 'anthropic-version':'2023-06-01' },
    body: JSON.stringify({ model: CLAUDE_MODELO, max_tokens: 900, system, messages })
  });
  const ai = await res.json().catch(() => ({}));
  const texto = ai.content?.[0]?.text;
  if (texto) return { texto };
  const msg = String(ai?.error?.message || '');
  return { error: /credit balance/i.test(msg) ? 'Sin créditos en la API de Anthropic.' : `Claude: ${msg.slice(0,160)}` };
}

async function bloqueado() {
  const desde = new Date(Date.now() - 15 * 60000).toISOString();
  const { count } = await sb.from('auth_fallos').select('id', { count: 'exact', head: true }).gte('ts', desde);
  return (count ?? 0) >= 20;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  try {
    const body = await req.json().catch(() => ({}));
    const { pin, accion, mensaje } = body as { pin?: string, accion?: string, mensaje?: string };

    if (await bloqueado()) return json({ ok:false, error:'Demasiados intentos de PIN. Espera 15 minutos.' }, 429);
    const { data: perfil } = await sb.from('perfil_atleta').select('clave,valor');
    const p = Object.fromEntries((perfil||[]).map((r:{clave:string,valor:string})=>[r.clave,r.valor]));
    if (!pin || String(pin).trim() !== String(p.coach_pin)) {
      await sb.from('auth_fallos').insert({ origen: 'nyso-chat' });
      await new Promise(r => setTimeout(r, 1200));
      return json({ ok:false, error:'pin' }, 401);
    }

    if (accion === 'historial') {
      const { data } = await sb.from('coach_chat').select('rol,contenido,created_at').order('id',{ascending:false}).limit(40);
      return json({ ok:true, mensajes: (data||[]).reverse() });
    }
    if (accion === 'borrar') {
      await sb.from('coach_chat').delete().gt('id', 0);
      return json({ ok:true });
    }
    if (accion !== 'enviar' || !mensaje || !String(mensaje).trim()) return json({ ok:false, error:'mensaje vacío' }, 400);
    const texto = String(mensaje).trim().slice(0, 2000);

    const inicioDia = new Date(`${fechaSantiago()}T00:00:00-03:00`).toISOString();
    const { count } = await sb.from('coach_chat').select('id', { count:'exact', head:true }).eq('rol','user').gte('created_at', inicioDia);
    if ((count||0) >= MAX_MSG_DIA) return json({ ok:false, error:`Límite de ${MAX_MSG_DIA} mensajes diarios alcanzado` }, 429);

    const GEMINI_KEY = p.gemini_api_key || Deno.env.get('GEMINI_API_KEY');
    const ANTHROPIC_KEY = p.anthropic_api_key || Deno.env.get('ANTHROPIC_API_KEY');
    if (!GEMINI_KEY && !ANTHROPIC_KEY) return json({ ok:false, error:'Falta configurar la API key de Gemini' }, 500);

    const [{ data: hist }, ctx] = await Promise.all([
      sb.from('coach_chat').select('rol,contenido').order('id',{ascending:false}).limit(20),
      contexto(p),
    ]);
    const messages: Msg[] = [...(hist||[]).reverse().map(h=>({ role: h.rol as Msg['role'], content: h.contenido })), { role:'user', content: texto }];
    while (messages.length && messages[0].role !== 'user') messages.shift();
    const system = SYSTEM(p.nombre || 'Benja', ctx);

    let r: {texto?: string, error?: string, saturado?: boolean} = { error: '' };
    if (GEMINI_KEY) r = await llamarGemini(GEMINI_KEY, system, messages);
    if (!r.texto && ANTHROPIC_KEY) {
      const rc = await llamarClaude(ANTHROPIC_KEY, system, messages);
      if (rc.texto) r = rc;
    }
    if (!r.texto) {
      console.log('coach sin respuesta', r.error);
      const msg = !GEMINI_KEY ? 'Falta la API key de Gemini.'
        : r.saturado ? 'Gemini está saturado en este momento (pasa a veces en el plan gratis). Intenta de nuevo en 1-2 minutos.'
        : `El coach no pudo responder. Detalle: ${String(r.error).slice(0,200)}`;
      return json({ ok:false, error: msg }, 502);
    }

    await sb.from('coach_chat').insert([{ rol:'user', contenido:texto }, { rol:'assistant', contenido:r.texto }]);
    return json({ ok:true, respuesta: r.texto });

  } catch (e) {
    return json({ ok:false, error:String(e) }, 500);
  }
});
