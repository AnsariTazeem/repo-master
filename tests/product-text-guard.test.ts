import { deepStrictEqual } from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fixtureCatalog } from './support/repository-fixtures.ts';

const root = new URL('..', import.meta.url).pathname;
const textFile = /\.(ts|tsx|css|md|html|json|txt)$/;

function files(path: string, found: string[] = []): string[] {
  if (!existsSync(path)) return found;
  if (!statSync(path).isDirectory()) {
    if (textFile.test(path)) found.push(path);
    return found;
  }
  for (const entry of readdirSync(path)) {
    if (entry === 'node_modules') continue;
    files(join(path, entry), found);
  }
  return found;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('product text names no reference repository, pull request number, or demo data', () => {
  const terms = new Set<string>();
  for (const repository of fixtureCatalog) {
    terms.add(repository.owner);
    terms.add(repository.name);
    terms.add(`${repository.owner}/${repository.name}`);
    for (const merge of repository.merges) {
      terms.add(String(merge.number));
      terms.add(merge.before);
      terms.add(merge.landed);
    }
  }
  const patterns = [
    ...[...terms].map((term) => new RegExp(/^\d+$/.test(term) ? `(?<![\\w.])#?${term}(?![\\w.])` : escape(term), 'i')),
    /\bdemo\b/i,
    /\bsample (repositor(y|ies)|data)\b/i,
  ];
  const targets = ['src', 'README.md', 'docs', 'index.html'].flatMap((name) => files(join(root, name)));
  const hits: string[] = [];
  for (const file of targets) {
    const text = readFileSync(file, 'utf8');
    for (const pattern of patterns) if (pattern.test(text)) hits.push(`${relative(root, file)}: ${pattern.source}`);
  }
  deepStrictEqual(hits, []);
});
