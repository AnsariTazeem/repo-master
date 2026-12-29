// The parent may have proxy settings; a clean-start check is only to its own loopback child.
import { Agent, get } from 'node:http';

export function loopbackResponse(base: string, path: string, budget = 15_000): Promise<Response> {
  const origin = new URL(base);
  const target = new URL(path, origin);
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || target.origin !== origin.origin) {
    return Promise.reject(new Error('Clean-start checks require a direct loopback address.'));
  }
  // Do not use a global agent that may be configured from the parent's environment.
  const agent = new Agent({ keepAlive: false });
  const limit = 1024 * 1024;
  return new Promise<Response>((resolve, reject) => {
    const request = get(target, { agent, signal: AbortSignal.timeout(budget) }, response => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on('error', reject);
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > limit) request.destroy(new Error('Clean-start response exceeded its size bound.'));
        else chunks.push(chunk);
      });
      response.on('end', () => {
        const type = response.headers['content-type'];
        const status = response.statusCode ?? 500;
        try {
          resolve(new Response(Buffer.concat(chunks), { status, headers: type ? { 'content-type': type } : {} }));
        } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
  }).finally(() => agent.destroy());
}
