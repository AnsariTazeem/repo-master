export interface MockReply {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
}

/** A fetch stand-in serving canned GitHub REST responses keyed by path and query. */
export function mockGithubFetch(routes: Record<string, unknown | MockReply>) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const key = url.pathname + url.search;
    calls.push({ url: key, headers: { ...(init?.headers as Record<string, string>) } });
    const route = routes[key];
    const reply: MockReply =
      route && typeof route === 'object' && ('status' in route || 'headers' in route || 'body' in route) ? (route as MockReply) : { body: route };
    if (route === undefined) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200, headers: reply.headers });
  }) as typeof fetch;
  return { fetch: fetchMock, calls };
}
