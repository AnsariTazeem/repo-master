
export async function checkHealth(signal: AbortSignal) {
  const response = await fetch('/api/health', { signal, credentials: 'omit' });
  if (!response.ok || (await response.json()).status !== 'ok') throw new Error('API health check failed');
}
