import { next } from '@vercel/functions';

const hopByHop = ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'host'];
const responseStrip = ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'content-length'];
const TIMEOUT_MS = 120_000;

function backendOrigin(): string | undefined {
  const value = process.env.BACKEND_ORIGIN;
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    if (value !== url.origin) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function json(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' },
  });
}

/** True when the upstream's cache-control is revision-pinned: starts with `private` and contains `immutable` or `max-age=`. Never passes `public`. */
function isPinned(upstreamCacheControl: string | null): boolean {
  if (!upstreamCacheControl) return false;
  const lc = upstreamCacheControl.toLowerCase();
  return lc.startsWith('private') && (lc.includes('immutable') || lc.includes('max-age='));
}

export default async function proxy(request: Request): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/')) return next();

  const origin = backendOrigin();
  if (!origin) return json(503, 'Backend origin is not configured');

  const secret = process.env.ORIGIN_SECRET;
  if (!secret) return json(503, 'Backend forwarding is not configured');

  const headers = new Headers(request.headers);
  for (const name of hopByHop) headers.delete(name);
  headers.set('x-origin-secret', secret);
  // Chat streams require an identity-encoded response so the SSE reader gets raw bytes.
  // All other routes forward the client's accept-encoding so the browser and proxy cache can receive compressed responses.
  if (url.pathname.startsWith('/api/chat')) {
    headers.set('accept-encoding', 'identity');
  }
  const realIp = request.headers.get('x-real-ip') ?? request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  if (realIp) headers.set('x-real-ip', realIp);
  else headers.delete('x-real-ip');

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  try {
    const upstream = await fetch(`${origin}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(hasBody ? { duplex: 'half' } : {}),
    } as RequestInit);

    // 304 Not Modified: forward with its ETag, no body transformation needed.
    if (upstream.status === 304) {
      const notModifiedHeaders = new Headers();
      const upstreamEtag = upstream.headers.get('etag');
      if (upstreamEtag) notModifiedHeaders.set('etag', upstreamEtag);
      return new Response(null, { status: 304, headers: notModifiedHeaders });
    }

    const responseHeaders = new Headers(upstream.headers);
    for (const name of responseStrip) responseHeaders.delete(name);

    // Determine cache-control: pass through pinned responses unchanged; force private, no-store for all others.
    const upstreamCc = upstream.headers.get('cache-control');
    if (isPinned(upstreamCc)) {
      // Keep the upstream's pinned cache-control and ETag so browsers and CDNs can cache revision-locked views.
      // content-encoding and vary also pass through for pinned compressed responses.
    } else {
      responseHeaders.set('cache-control', 'private, no-store');
      // Strip content-encoding for non-pinned responses (identity was forced for those paths that need it).
      responseHeaders.delete('content-encoding');
      responseHeaders.delete('vary');
    }

    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return json(504, 'Backend timed out');
    }
    return json(502, 'Backend is unreachable');
  }
}
