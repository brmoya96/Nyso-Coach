// nyso-whoop v9 — campos correctos de Intervals REST API
// v9: guarda SpO2 nocturna (Pulse Ox) y usa fecha de Santiago.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const sb = createClient(SUPABASE_URL, SERVICE_KEY);

function fechaSantiago(offsetDias = 0) {
  const d = new Date(Date.now() + offsetDias * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(d);
}
function mean(a: number[]) { return a.reduce((s,v)=>s+v,0)/a.length; }
function std(a: number[], m: number) { return Math.sqrt(a.reduce((s,v)=>s+(v-m)**2,0)/a.length)||0.01; }
function zcomp(val: number, m: number, s: number, inv=false) {
  return Math.max(1, Math.min(100, 50+(inv?-1:1)*((val-m)/s)*15));
}
function parseResp(comments: string|null): number|null {
  if (!comments) return null;
  const m = comments.match(/resp:\s*(\d+(?:\.\d+)?)/i);
  return m ? parseFloat(m[1]) : null;
}

function calcRecovery(
  hrv: number, rhr: number, sleep_sc: number, sleep_q: number,
  resp: number|null,
  bl: {hrv:number,rhr:number,sleep_sc:number,resp?:number}[]
) {
  const lnHRV = Math.log(hrv);
  const lnB   = bl.map(b=>Math.log(b.hrv)); const lnM=mean(lnB), lnS=std(lnB,lnM);
  const rB    = bl.map(b=>b.rhr);           const rM=mean(rB),   rS=std(rB,rM);
  const sB    = bl.map(b=>b.sleep_sc);      const sM=mean(sB),   sS=std(sB,sM);

  const hc = zcomp(lnHRV, lnM, lnS);
  const rc = zcomp(rhr,   rM,  rS,  true);
  const sc = zcomp(sleep_sc, sM, sS);

  let respC: number|null = null;
  if (resp !== null) {
    const rB2 = bl.map(b=>b.resp).filter((v): v is number => v!==undefined&&v>0);
    respC = rB2.length>=3 ? zcomp(resp, mean(rB2), std(rB2,mean(rB2)), true) : zcomp(resp, 14, 1.5, true);
  }

  const drop = (Math.exp(lnM)-hrv)/Math.exp(lnM)*100;
  let wH=0.50, wR=0.25, wS=0.25, wP=0.0;
  if (respC!==null) { wH=0.50; wR=0.20; wS=0.20; wP=0.10; }
  if (drop>15) { wH=0.60; wR=respC?0.15:0.20; wS=respC?0.15:0.20; wP=respC?0.10:0.0; }

  const base  = hc*wH + rc*wR + sc*wS + (respC??0)*wP;
  const qPen  = respC===null ? (sleep_q-1)*1.5 : 0;
  const score = Math.round(Math.max(1, Math.min(100, base-qPen)));

  return {
    score,
    color:      score>=67?'verde':score>=34?'amarillo':'rojo',
    hrv_score:  Math.round(hc),
    rhr_score:  Math.round(rc),
    sleep_s:    Math.round(sc),
    resp_score: respC!==null ? Math.round(respC) : null,
    hrv_drop:   Math.round(drop*10)/10,
    hrv_weight: Math.round(wH*100),
    has_resp:   respC!==null,
    ln_hrv:     Math.round(lnHRV*1000)/1000,
    hrv_bl:     Math.round(Math.exp(lnM)*10)/10,
    rhr_bl:     Math.round(rM*10)/10,
  };
}

async function fetchWellness(apiKey: string, oldest: string, newest: string) {
  const auth = btoa(`API_KEY:${apiKey}`);
  const res  = await fetch(
    `https://intervals.icu/api/v1/athlete/0/wellness?oldest=${oldest}&newest=${newest}`,
    { headers: { 'Authorization': `Basic ${auth}`, 'Accept': 'application/json' } }
  );
  if (!res.ok) throw new Error(`Intervals API ${res.status}: ${await res.text()}`);
  return res.json();
}

Deno.serve(async (_req) => {
  try {
    const today  = fechaSantiago();
    const oldest = fechaSantiago(-30);

    const {data:perfil} = await sb.from('perfil_atleta').select('clave,valor');
    const p = Object.fromEntries((perfil||[]).map((r:{clave:string,valor:string})=>[r.clave,r.valor]));
    const ICU_KEY = p.intervals_api_key;
    if (!ICU_KEY) throw new Error('Sin intervals_api_key');

    const records: Record<string,unknown>[] = await fetchWellness(ICU_KEY, oldest, today);

    const todayRec = records.find(r => r.id === today);
    const histRecs = records.filter(r => r.id !== today).reverse();

    const hrv_hoy  = todayRec ? Number(todayRec.hrv      ||0)||null : null;
    const rhr_hoy  = todayRec ? Number(todayRec.restingHR||0)||null : null;
    const sleep_sc = todayRec ? Number(todayRec.sleepScore||0)||null : null;
    const sleep_h  = todayRec ? Number(todayRec.sleepSecs ||0)/3600||null : null;
    const sleep_q  = todayRec ? Number(todayRec.sleepQuality||3) : 3;
    const comments = todayRec ? String(todayRec.comments||'') : '';
    const spo2     = todayRec ? (Number(todayRec.spO2 ?? todayRec.spo2 ?? 0) || null) : null;
    const resp_native = todayRec && todayRec.respiration ? Number(todayRec.respiration) : null;
    const resp_manual = parseResp(comments);
    const resp_rate   = resp_native ?? resp_manual;

    if (!hrv_hoy || !rhr_hoy || !sleep_sc) {
      return new Response(JSON.stringify({
        ok:true, skipped:true,
        reason:'Datos incompletos en Intervals',
        hrv_hoy, rhr_hoy, sleep_sc, spo2, comments
      }), { headers:{'Content-Type':'application/json'} });
    }

    // Baseline 28 días (más recientes primero)
    const intBL = histRecs
      .filter(r=>Number(r.hrv||0)>0 && Number(r.restingHR||0)>30)
      .map(r => ({
        hrv:      Number(r.hrv),
        rhr:      Number(r.restingHR),
        sleep_sc: Number(r.sleepScore)||77,
        resp:     (r.respiration ? Number(r.respiration) : parseResp(String(r.comments||''))) ?? undefined
      })).slice(0,28);

    let baseline = intBL;
    if (baseline.length<7) {
      const {data:dbRows} = await sb.from('recovery_metrics')
        .select('hrv_hoy,fc_reposo_hoy,sleep_perf_pct,resp_rate')
        .not('hrv_hoy','is',null).not('fc_reposo_hoy','is',null)
        .neq('fecha',today).order('fecha',{ascending:false}).limit(28);
      baseline = [...intBL,...(dbRows||[]).map(r=>({ hrv:Number(r.hrv_hoy), rhr:Number(r.fc_reposo_hoy), sleep_sc:Number(r.sleep_perf_pct)||77, resp:r.resp_rate?Number(r.resp_rate):undefined }))].slice(0,28);
    }
    if (baseline.length<3) baseline=Array(7).fill({hrv:Number(p.hrv_promedio_historico)||43,rhr:Number(p.fc_reposo_promedio)||53,sleep_sc:77});

    const rec = calcRecovery(hrv_hoy, rhr_hoy, sleep_sc, sleep_q, resp_rate, baseline);
    const sleep_need = Math.round(480+Math.max(0,(80-sleep_sc)/10*6));

    await sb.from('recovery_metrics').upsert({
      fecha:today, recovery_score:rec.score, recovery_color:rec.color,
      hrv_hoy, hrv_baseline:rec.hrv_bl, hrv_score:rec.hrv_score,
      fc_reposo_hoy:rhr_hoy, fc_reposo_baseline:rec.rhr_bl, fc_reposo_score:rec.rhr_score,
      horas_sueno:sleep_h, sleep_score:rec.sleep_s, sleep_perf_pct:sleep_sc,
      sleep_need_min:sleep_need, sleep_quality:sleep_q,
      resp_rate, spo2, ln_hrv:rec.ln_hrv,
      hrv_drop_pct:rec.hrv_drop, hrv_weight_used:rec.hrv_weight,
      fuente_datos:'intervals'
    }, {onConflict:'fecha'});

    await sb.from('analisis_diarios').upsert({
      fecha:today, hrv:hrv_hoy, fc_reposo:rhr_hoy,
      horas_sueno:sleep_h, sleep_score:sleep_sc,
    }, {onConflict:'fecha', ignoreDuplicates:false});

    return new Response(JSON.stringify({
      ok:true, fecha:today,
      recovery_score:rec.score, recovery_color:rec.color,
      hrv_hoy, rhr_hoy, sleep_sc, sleep_q, spo2,
      resp_rate, has_resp:rec.has_resp,
      resp_source: resp_native ? 'garmin_nativo' : resp_manual ? 'manual_comments' : 'sin_resp',
      hrv_bl:rec.hrv_bl, rhr_bl:rec.rhr_bl,
      baseline_days:baseline.length,
    }), {headers:{'Content-Type':'application/json'}});

  } catch(e) {
    return new Response(JSON.stringify({ok:false,error:String(e)}),
      {status:500,headers:{'Content-Type':'application/json'}});
  }
});
