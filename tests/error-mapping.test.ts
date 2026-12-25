import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import fastify from 'fastify';
import { AppError, httpStatusByCode } from '../src/server/errors.ts';
import { registerErrorHandler } from '../src/server/http/index.ts';
import { PageError } from '../src/server/merges/index.ts';
import { RequestError } from '../src/server/repositories/index.ts';

test('each error code maps to one HTTP status', () => {
  strictEqual(new AppError('not-found', 'x').status, 404);
  strictEqual(new AppError('storage-full', 'x').status, 507);
  strictEqual(new RequestError('x').status, 400);
  strictEqual(new RequestError('x', 'forbidden').status, 403);
  strictEqual(new PageError('x').status, 400);
  ok(new RequestError('x') instanceof AppError);
  ok(Object.values(httpStatusByCode).every((status) => status >= 400));
});

test('the HTTP layer answers an application error with its mapped status and message', async () => {
  const app = fastify();
  registerErrorHandler(app);
  app.get('/missing', () => {
    throw new AppError('not-found', 'Nothing here');
  });
  app.get('/broken', () => {
    throw new Error('boom');
  });
  const missing = await app.inject('/missing');
  strictEqual(missing.statusCode, 404);
  deepStrictEqual(missing.json(), { error: 'Nothing here' });
  const broken = await app.inject('/broken');
  strictEqual(broken.statusCode, 500);
  deepStrictEqual(broken.json(), { error: 'Internal server error' });
  await app.close();
});

test('unexpected chat errors record an event without exception text or a request body', async (context) => {
  const lines: string[] = [];
  const app = fastify({ logger: { level: 'error', stream: { write: (line: string) => { lines.push(line); } } } });
  context.after(() => app.close());
  registerErrorHandler(app);
  app.post<{ Body: { question: string } }>('/api/chat', (request) => {
    throw new Error(request.body.question);
  });
  const question = 'private diagnostic fixture';
  const response = await app.inject({ method: 'POST', url: '/api/chat', payload: { question } });
  strictEqual(response.statusCode, 500);
  deepStrictEqual(response.json(), { error: 'Internal server error' });
  ok(lines.some((line) => JSON.parse(line).msg === 'Chat request failed'));
  ok(!lines.join('').includes(question));
});
