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

const mergeViewPath = /^\/api\/repositories\/[^/]+\/[^/]+\/merges\/\d+\/view$/;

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
  // Fetch may decode compressed upstream bodies while preserving their original headers.
  headers.set('accept-encoding', 'identity');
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

    const responseHeaders = new Headers(upstream.headers);
    for (const name of responseStrip) responseHeaders.delete(name);
    const encoded = responseHeaders.has('content-encoding');
    responseHeaders.delete('content-encoding');
    if (encoded) responseHeaders.delete('etag');

    // The URL stays the same when a summary is regenerated or repository access changes.
    // Revalidate against the current visitor and the current representation on every reuse.
    const directives = new Set(responseHeaders.get('cache-control')?.split(',').map((part) => part.trim().toLowerCase()));
    const revalidate =
      (request.method === 'GET' || request.method === 'HEAD') &&
      mergeViewPath.test(url.pathname) && !encoded && !responseHeaders.has('set-cookie') &&
      directives.has('private') && !directives.has('public') && !directives.has('no-store') &&
      (upstream.status === 200 || upstream.status === 304) && responseHeaders.has('etag');
    responseHeaders.set('cache-control', revalidate ? 'private, no-cache' : 'private, no-store');
    if (revalidate) {
      const vary = responseHeaders.get('vary')?.split(',').map((value) => value.trim().toLowerCase()) ?? [];
      if (!vary.includes('cookie') && !vary.includes('*')) responseHeaders.append('vary', 'cookie');
    }

    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return json(504, 'Backend timed out');
    }
    return json(502, 'Backend is unreachable');
  }
}
