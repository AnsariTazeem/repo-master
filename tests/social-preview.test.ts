import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const head = readFileSync('index.html', 'utf8').match(/<head\b[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? '';
const tags = Array.from(head.matchAll(/<meta\b[^>]*>/gi), ([tag]) =>
  Object.fromEntries(Array.from(tag.matchAll(/([\w:-]+)\s*=\s*(["'])(.*?)\2/g), ([, key, , value]) => [key, value])));

function meta(key: string): string {
  const namespace = key.startsWith('og:') ? 'property' : 'name';
  const values = tags.filter((tag) => tag[namespace] === key).map((tag) => tag.content?.trim());
  assert.equal(values.length, 1, `Expected one static ${key} tag`);
  assert.ok(values[0], `Missing content for ${key}`);
  return values[0];
}

test('the initial HTML advertises one descriptive large image card without executing JavaScript', () => {
  assert.equal(meta('og:type'), 'website');
  assert.equal(meta('og:site_name'), 'Repo Master');
  assert.equal(meta('twitter:card'), 'summary_large_image');
  for (const key of ['title', 'description', 'image', 'image:alt']) {
    assert.equal(meta('twitter:' + key), meta('og:' + key));
  }
  assert.match(meta('og:title'), /Repo Master/);
});

test('the card image URL resolves to a compact PNG with the advertised dimensions', () => {
  const url = new URL(meta('og:image'));
  assert.equal(url.origin, 'https://repomaster-v1.vercel.app');
  assert.equal(url.username + url.password + url.search + url.hash, '');
  assert.equal(meta('og:image:type'), 'image/png');
  const image = readFileSync(join('public', url.pathname));
  assert.deepEqual(image.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(image.toString('ascii', 12, 16), 'IHDR');
  const dimensions = [image.readUInt32BE(16), image.readUInt32BE(20)];
  assert.deepEqual(dimensions, [1200, 630]);
  assert.deepEqual(dimensions.map(String), [meta('og:image:width'), meta('og:image:height')]);
  assert.ok(image.length < 1024 * 1024, 'Keep the sharing image below 1 MiB');
});
