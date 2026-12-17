// nyso-datos v1 — lectura para la app Nyso, protegida con el PIN del coach.
// Reemplaza la lectura directa con la anon key (las tablas ya no tienen políticas anon).
// POST { pin, t: 'tabla', q: 'query string de PostgREST' }  → filas
// POST { pin, ping: true }                                   → { ok: true } (para validar el PIN)
// Solo lectura, solo las tablas de la lista, sin embeds (select con paréntesis).
import { createClient } from 'jsr:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const sb = createClient(SUPABASE_URL, SERVICE_KEY);

const TABLAS = new Set([
  'actividades', 'actividades_detalle', 'analisis_diarios', 'app_config', 'fitness_diario',
  'planes_semanales', 'recovery_metrics', 'registro_nutricion', 'sesiones_planificadas',
]);
const MAX_FALLOS = 20;        // intentos fallidos permitidos...
const VENTANA_MIN = 15;       // ...en esta ventana; después se bloquea hasta que baje

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST,OPTIONS',
  'Access-Control-Allow-Headers': 'apikey,Authorization,Content-Type',
  'Content-Type': 'application/json',
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: CORS });

async function pinValido(pin: unknown): Promise<'ok' | 'pin' | 'bloqueado'> {
  const desde = new Date(Date.now() - VENTANA_MIN * 60000).toISOString();
  const { count } = await sb.from('auth_fallos').select('id', { count: 'exact', head: true }).gte('ts', desde);
  if ((count ?? 0) >= MAX_FALLOS) return 'bloqueado';
  const { data } = await sb.from('perfil_atleta').select('valor').eq('clave', 'coach_pin').maybeSingle();
  if (pin && data?.valor && String(pin).trim() === String(data.valor)) return 'ok';
  await sb.from('auth_fallos').insert({ origen: 'nyso-datos' });
  await new Promise((r) => setTimeout(r, 1200));
  return 'pin';
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method !== 'POST') return json({ ok: false, error: 'Método no permitido' }, 405);
  try {
    const b = await req.json().catch(() => ({})) as Record<string, unknown>;
    const v = await pinValido(b.pin);
    if (v === 'bloqueado') return json({ ok: false, error: 'bloqueado' }, 429);
    if (v === 'pin') return json({ ok: false, error: 'pin' }, 401);
    if (b.ping) return json({ ok: true });

    const t = String(b.t || '');
    if (!TABLAS.has(t)) return json({ ok: false, error: 'Tabla no permitida' }, 400);
    const q = new URLSearchParams(String(b.q || ''));
    if ((q.get('select') || '').includes('(')) return json({ ok: false, error: 'Embeds no permitidos' }, 400);
    if (!q.has('limit')) q.set('limit', '1000');

    const r = await fetch(`${SUPABASE_URL}/rest/v1/${t}?${q.toString()}`, {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, Accept: 'application/json' },
    });
    const body = await r.text();
    return new Response(body, { status: r.status, headers: CORS });
  } catch (e) {
    return json({ ok: false, error: String(e) }, 500);
  }
});
