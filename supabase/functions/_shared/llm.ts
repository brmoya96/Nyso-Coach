// Generación de texto para los mensajes de Telegram: Gemini (plan gratis) primero, Claude como respaldo.
// Igual que nyso-chat. Las keys vienen de perfil_atleta (gemini_api_key / anthropic_api_key) o de Secrets.
// gemini-3.8-flash quedó al final: en dic-2026 se colgaba >60 s incluso con prompts mínimos.
const GEMINI_MODELOS = ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash'];
const TIMEOUT_MS = 40000;      // por llamada
const PRESUPUESTO_MS = 100000; // total para Gemini; las funciones se cortan a los 150 s
const CLAUDE_MODELO = 'claude-sonnet-4-6';

async function gemini(key: string, system: string, user: string, maxTokens: number) {
  const errores: string[] = [];
  const t0 = Date.now();
  for (const modelo of GEMINI_MODELOS) {
    for (let intento = 0; intento < 2; intento++) {
      const resta = PRESUPUESTO_MS - (Date.now() - t0);
      if (resta < 5000) return { error: [...errores, 'sin tiempo'].join(' | ') };
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          generationConfig: { maxOutputTokens: maxTokens, temperature: 0.6 },
        }),
        signal: AbortSignal.timeout(Math.min(TIMEOUT_MS, resta)),
      }).catch((e) => ({ ok: false, status: 0, json: async () => ({ error: { message: `timeout/red: ${e}` } }) }) as unknown as Response);
      const d = await res.json().catch(() => ({}));
      const texto = (d?.candidates?.[0]?.content?.parts || []).map((p: { text?: string }) => p.text || '').join('').trim();
      if (res.ok && texto) return { texto, modelo };
      const err = `${modelo}: ${res.status} ${String(d?.error?.message || d?.candidates?.[0]?.finishReason || 'sin texto').slice(0, 120)}`;
      console.log('gemini fallo', err);
      if ((res.status === 503 || res.status === 429) && intento === 0) { await new Promise((r) => setTimeout(r, 2000)); continue; }
      errores.push(err);
      if (res.status === 401 || res.status === 403 || (res.status === 400 && /API key/i.test(err))) return { error: err };
      break;
    }
  }
  return { error: errores.join(' | ') };
}

async function claude(key: string, system: string, user: string, maxTokens: number) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: CLAUDE_MODELO, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] }),
  });
  const ai = await res.json().catch(() => ({}));
  const texto = ai.content?.[0]?.text;
  if (texto) return { texto, modelo: CLAUDE_MODELO };
  return { error: `Claude: ${String(ai?.error?.message || res.status).slice(0, 160)}` };
}

export async function generarTexto(p: Record<string, string>, system: string, user: string, maxTokens = 2048): Promise<{ texto: string, modelo: string }> {
  const gKey = p.gemini_api_key || Deno.env.get('GEMINI_API_KEY');
  const aKey = p.anthropic_api_key || Deno.env.get('ANTHROPIC_API_KEY');
  if (!gKey && !aKey) throw new Error('Sin API key de Gemini ni de Anthropic');
  const errores: string[] = [];
  if (gKey) {
    const r = await gemini(gKey, system, user, maxTokens);
    if (r.texto) return r as { texto: string, modelo: string };
    errores.push(r.error || 'gemini sin texto');
  }
  if (aKey) {
    const r = await claude(aKey, system, user, maxTokens);
    if (r.texto) return r as { texto: string, modelo: string };
    errores.push(r.error || 'claude sin texto');
  }
  throw new Error(`Sin respuesta del modelo: ${errores.join(' || ')}`);
}
