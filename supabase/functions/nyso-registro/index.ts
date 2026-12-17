// nyso-registro v2 — escritura desde la app Nyso (protegida con el PIN del coach)
// v2: bloqueo tras 20 PIN incorrectos en 15 min (tabla auth_fallos, compartida con nyso-datos y nyso-chat).
// POST { pin, accion: 'nutricion', actividad_id, carbs_g, liquido_ml, sodio_mg, productos, estomago, sintomas, notas }
//      { pin, accion: 'borrar_nutricion', actividad_id }
// Guarda la bitácora de nutrición/estómago y anota los carbohidratos ingeridos en la actividad de Intervals.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST,OPTIONS',
  'Access-Control-Allow-Headers': 'apikey,Authorization,Content-Type',
  'Content-Type': 'application/json'
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: CORS });
const entero = (v: unknown, max: number) => { const x = Math.round(Number(v)); return isNaN(x) || x < 0 ? null : Math.min(x, max); };
const texto = (v: unknown, max = 300) => v == null ? null : String(v).trim().slice(0, max) || null;

async function bloqueado() {
  const desde = new Date(Date.now() - 15 * 60000).toISOString();
  const { count } = await sb.from('auth_fallos').select('id', { count: 'exact', head: true }).gte('ts', desde);
  return (count ?? 0) >= 20;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  try {
    const b = await req.json().catch(() => ({})) as Record<string, unknown>;
    if (await bloqueado()) return json({ ok: false, error: 'bloqueado' }, 429);
    const { data: perfil } = await sb.from('perfil_atleta').select('clave,valor').in('clave', ['coach_pin', 'intervals_api_key']);
    const p = Object.fromEntries((perfil || []).map((r: {clave: string, valor: string}) => [r.clave, r.valor]));
    if (!b.pin || String(b.pin).trim() !== String(p.coach_pin)) {
      await sb.from('auth_fallos').insert({ origen: 'nyso-registro' });
      await new Promise(r => setTimeout(r, 1200));
      return json({ ok: false, error: 'pin' }, 401);
    }

    const actividadId = texto(b.actividad_id, 40);
    if (!actividadId) return json({ ok: false, error: 'Falta actividad_id' }, 400);

    if (b.accion === 'borrar_nutricion') {
      await sb.from('registro_nutricion').delete().eq('actividad_id', actividadId);
      return json({ ok: true });
    }
    if (b.accion !== 'nutricion') return json({ ok: false, error: 'Acción desconocida' }, 400);

    const { data: act } = await sb.from('actividades').select('fecha,tipo,duracion_min').eq('id', actividadId).maybeSingle();
    if (!act) return json({ ok: false, error: 'Actividad no encontrada' }, 404);

    const carbs = entero(b.carbs_g, 2000);
    const estomago = entero(b.estomago, 5);
    const fila = {
      actividad_id: actividadId,
      fecha: act.fecha,
      tipo: act.tipo,
      duracion_min: act.duracion_min,
      carbs_g: carbs,
      carbs_por_hora: carbs != null && act.duracion_min ? Math.round(carbs / (act.duracion_min / 60)) : null,
      liquido_ml: entero(b.liquido_ml, 15000),
      sodio_mg: entero(b.sodio_mg, 20000),
      productos: texto(b.productos),
      estomago: estomago && estomago >= 1 ? estomago : null,
      sintomas: texto(b.sintomas),
      notas: texto(b.notas, 600),
      updated_at: new Date().toISOString(),
    };
    const { error } = await sb.from('registro_nutricion').upsert(fila, { onConflict: 'actividad_id' });
    if (error) return json({ ok: false, error: error.message }, 500);

    // Anotar carbohidratos ingeridos en Intervals (así Intervals calcula el balance usado vs ingerido)
    let intervals = 'omitido';
    if (carbs != null && p.intervals_api_key) {
      const r = await fetch(`https://intervals.icu/api/v1/activity/${actividadId}`, {
        method: 'PUT',
        headers: { 'Authorization': `Basic ${btoa(`API_KEY:${p.intervals_api_key}`)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ carbs_ingested: carbs })
      });
      intervals = r.ok ? 'actualizado' : `error ${r.status}`;
      if (r.ok) await sb.from('actividades_detalle').update({ carbs_ingested_g: carbs }).eq('id', actividadId);
    }
    return json({ ok: true, registro: fila, intervals });
  } catch (e) {
    return json({ ok: false, error: String(e) }, 500);
  }
});
