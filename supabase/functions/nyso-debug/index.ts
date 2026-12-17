// nyso-debug desactivada (2026-12-10): exponía datos de Intervals sin autenticación.
Deno.serve(() => new Response('Gone', { status: 410 }));
