# Coach Triatlón 🏊🚴🏃

Agente de coaching diario para triatletas. Cada mañana a las 5:50am (Santiago) lee tus datos de Intervals.icu, los analiza con Claude AI, y te manda un resumen personalizado a Telegram.

## Qué hace

- Lee tu sueño, HRV y FC reposo de la noche anterior
- Revisa tu CTL, ATL y TSB actuales
- Analiza tus entrenamientos de los últimos 7 días
- Detecta banderas (sobreentrenamiento, sueño deficiente, HRV bajo)
- Recomienda qué hacer hoy específicamente
- Te avisa cuántos días faltan para tu próxima carrera

## Setup (una sola vez)

### 1. Fork este repositorio
Click en "Fork" arriba a la derecha en GitHub.

### 2. Agregar los secrets
Ve a tu repositorio → Settings → Secrets and variables → Actions → New repository secret

Agrega estos 7 secrets:

| Secret | Valor |
|--------|-------|
| `INTERVALS_ATHLETE_ID` | Tu athlete ID de Intervals.icu (ej: i259597) |
| `INTERVALS_API_KEY` | Tu API key de Intervals.icu |
| `TELEGRAM_BOT_TOKEN` | Token de tu bot (de @BotFather) |
| `TELEGRAM_CHAT_ID` | Tu Chat ID (de @userinfobot) |
| `ANTHROPIC_API_KEY` | Tu API key de console.anthropic.com |
| `SUPABASE_URL` | URL del proyecto Supabase |
| `SUPABASE_KEY` | Service key de Supabase |

### 3. Habilitar GitHub Actions
Ve a la pestaña "Actions" en tu repositorio y click "Enable Actions" si aparece.

### 4. Probar manualmente
Ve a Actions → Coach Triatlón - Mensaje Diario → Run workflow → Run workflow

Si todo está bien, en 1-2 minutos te llega el mensaje en Telegram.

### 5. Listo
Desde ese momento corre automático cada mañana a las 5:50am. No necesitas hacer nada.

## Horario

GitHub Actions solo entiende UTC, así que cada workflow corre en los dos horarios posibles (verano UTC-3 e invierno UTC-4) y el script decide en hora de Santiago:
- **Mensaje diario:** 5:50am Santiago, una vez al día.
- **Alertas:** cada hora entre 6:00 y 22:59 Santiago (máx. 2 alertas/día + hasta 4 análisis post-entreno).
- **Resumen semanal:** domingo 20:00 Santiago.

No hay que tocar los cron al cambiar la hora en Chile.

## Fuentes de datos

- **Intervals.icu** es la única fuente de wellness, actividades, umbrales (FTP, LTHR, ritmo umbral, zonas FC) y calendario de carreras (eventos `RACE_A/B/C`).
- Para actualizar umbrales después de un test: cámbialos en Intervals → Settings. Los scripts los leen solos.
- Objetivo de CTL opcional: fila `ctl_objetivo` en la tabla `perfil_atleta` de Supabase.

## Costo estimado

- GitHub Actions: **gratis** (usa ~2 min/día de los 2000 min/mes gratis)
- Telegram: **gratis**
- Intervals.icu API: **gratis**
- Anthropic API: **~$1-3 USD/mes** con Claude Haiku

## Escalamiento futuro

Este repositorio está diseñado para crecer:
- [ ] Análisis post-entreno (trigger cuando llega actividad nueva)
- [ ] Alerta inmediata si HRV cae mucho
- [ ] Resumen semanal los domingos
- [ ] Protocolo pre-carrera automático
- [ ] Dashboard web

## Backend en Supabase (sistema vigente)

Desde jul-2026 los GitHub Actions están deshabilitados y todo corre en Supabase (edge functions + pg_cron).
El código de las funciones está en `supabase/functions/` y es lo que está desplegado.

| Función | Qué hace | Disparo |
|---|---|---|
| `nyso-whoop` | Recovery del día desde el wellness de Intervals | cron 4×/día |
| `nyso-sync` | Actividades, CTL/ATL/TSB, próxima carrera, umbrales | cron 5×/día |
| `nyso-diario` | Mensaje diario a Telegram | cron 9:00 y 11:00 (UTC-3) |
| `nyso-alertas` | Post-entreno a Telegram | cron 21:00 (UTC-3) |
| `nyso-resumen-semanal` | Resumen semanal a Telegram | cron domingo 20:15 (UTC-3) |
| `nyso-tp-sync` | Plan de TrainingPeaks → Intervals | cron 3×/día |
| `nyso-trigger` | Botón SYNC de la app | app |
| `nyso-datos` | Lectura de datos para la app (con PIN) | app |
| `nyso-chat` / `nyso-registro` | Coach y bitácora de nutrición (con PIN) | app |
| `nyso-dashboard`, `nyso-debug` | Desactivadas (410) | — |

Los textos de Telegram los escribe Gemini (`gemini_api_key` en `perfil_atleta`) y Claude queda de respaldo
(`_shared/llm.ts`). Las tablas no tienen acceso con la anon key: la app lee vía `nyso-datos` con el PIN,
y tras 20 PIN incorrectos en 15 minutos se bloquea el acceso (tabla `auth_fallos`).

Para desplegar: `supabase functions deploy <nombre> --project-ref ooziprpnyoorifmemser`
(las que tienen `verify_jwt` desactivado: todas salvo `nyso-debug` y `nyso-tp-sync`, usar `--no-verify-jwt`).
