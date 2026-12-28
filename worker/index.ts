// GapShap Worker entry point.
//
// Routes:
//   GET /api/health  -> { ok: true }
//   GET /api/stats   -> { online } (exact count, from the Durable Object)
//   GET /api/ws      -> WebSocket upgrade, handed to MatchmakerRoom
//   everything else  -> static assets (the built single-page app)

import type { Env } from './types';

export { MatchmakerRoom } from './room';

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  // The app needs the microphone; nothing else sensitive is ever requested.
  'Permissions-Policy': 'microphone=(self), camera=(), geolocation=(), payment=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};

function withSecurityHeaders(response: Response): Response {
  // WebSocket upgrade responses (101) must be returned untouched.
  if (response.status === 101) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function json(body: unknown, status = 200): Response {
  return withSecurityHeaders(
    Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } }),
  );
}

/**
 * Same-host Origin check. Browsers always send Origin on WebSocket
 * handshakes and POSTs; when present it must match the request host, which
 * stops other sites from opening sockets or calling the API cross-origin.
 * Requests without an Origin header (curl, health checks) are allowed.
 */
function originAllowed(request: Request, url: URL): boolean {
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  try {
    return new URL(origin).host === url.host;
  } catch {
    return false;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/api/')) {
        if (!originAllowed(request, url)) {
          return json({ error: 'cross-origin request rejected' }, 403);
        }
        if (request.method !== 'GET') {
          return json({ error: 'method not allowed' }, 405);
        }
        switch (url.pathname) {
          case '/api/health':
            return json({ ok: true });
          case '/api/stats':
          case '/api/ws': {
            if (
              url.pathname === '/api/ws' &&
              request.headers.get('Upgrade')?.toLowerCase() !== 'websocket'
            ) {
              return json({ error: 'websocket upgrade required' }, 426);
            }
            const id = env.MATCHMAKER.idFromName('global');
            const stub = env.MATCHMAKER.get(id);
            return withSecurityHeaders(await stub.fetch(request));
          }
          default:
            return json({ error: 'not found' }, 404);
        }
      }

      if (!env.ASSETS) return json({ error: 'not found' }, 404);
      return withSecurityHeaders(await env.ASSETS.fetch(request));
    } catch {
      return json({ error: 'internal error' }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
