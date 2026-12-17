// nyso-dashboard desactivada (2026-12-16): servía HTML con los datos de recovery a cualquiera, sin PIN.
// La app vigente es nyso-dashboard.html (GitHub Pages), que lee vía nyso-datos con PIN.
// Código anterior (v3) respaldado en la carpeta del proyecto: backups/nyso-dashboard-v3-index.ts
Deno.serve(() => new Response('Gone', { status: 410 }));
