
export async function checkHealth(signal: AbortSignal) {
  const response = await fetch('/api/health', { signal });
  if (!response.ok || (await response.json()).status !== 'ok') throw new Error('API health check failed');
}
