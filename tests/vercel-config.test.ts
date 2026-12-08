import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const raw = readFileSync('vercel.json', 'utf8');
const config = JSON.parse(raw);
const routes: Array<Record<string, any>> = config.routes;

test('API requests are handled by the routing middleware, not a route', () => {
  assert.equal(routes.some((route) => String(route.src).startsWith('/api')), false);
  assert.equal(routes.some((route) => String(route.dest ?? '').startsWith('http')), false);
  assert.deepEqual(config.proxy, { entrypoint: 'proxy.ts' });
});

test('filesystem handle precedes the index.html fallback', () => {
  const fs = routes.findIndex((route) => route.handle === 'filesystem');
  const fallback = routes.findIndex((route) => route.dest === '/index.html');
  assert.ok(fs >= 0 && fallback > fs);
  assert.equal(routes[fallback].src, '/(.*)');
});

test('assets are cached as immutable and index.html is not cached', () => {
  const assets = routes.find((route) => route.src === '/assets/(.*)');
  assert.match(assets?.headers['cache-control'], /immutable/);
  const fallback = routes.find((route) => route.dest === '/index.html');
  assert.equal(fallback?.headers['cache-control'], 'no-cache');
});

test('build settings match the Vite client build', () => {
  assert.equal(config.buildCommand, 'npx vite build');
  assert.equal(config.installCommand, 'npm ci');
  const vite = readFileSync('vite.config.ts', 'utf8');
  assert.ok(vite.includes(`outDir: '${config.outputDirectory}'`));
});

test('vercel.json contains no secret value', () => {
  assert.doesNotMatch(raw, /secret"?\s*:\s*"(?!\$)/i);
  assert.equal([...raw.matchAll(/\$[A-Z_]+/g)].length, 0);
});

test('client sources use relative API URLs only', () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.tsx?$/.test(name)) files.push(path);
    }
  };
  walk('src/client');
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /(fetch\(|['"`])https?:\/\/[^'"`\s]*\/api/, file);
    assert.doesNotMatch(text, /fetch\(\s*[`'"]https?:/, file);
  }
});
