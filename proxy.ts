import { next } from '@vercel/functions';

export const BACKEND_ORIGIN = 'http://16.178.39.156';

const hopByHop = ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'host'];

function json(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export default async function proxy(request: Request): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/')) return next();

  const secret = process.env.ORIGIN_SECRET;
  if (!secret) return json(503, 'Backend forwarding is not configured');

  const headers = new Headers(request.headers);
  for (const name of hopByHop) headers.delete(name);
  headers.set('x-origin-secret', secret);
  const realIp = request.headers.get('x-real-ip') ?? request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  if (realIp) headers.set('x-real-ip', realIp);
  else headers.delete('x-real-ip');

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  try {
    return await fetch(`${BACKEND_ORIGIN}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      redirect: 'manual',
      ...(hasBody ? { duplex: 'half' } : {}),
    } as RequestInit);
  } catch {
    return json(502, 'Backend is unreachable');
  }
}
