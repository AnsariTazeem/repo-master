import { deepStrictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { fixtureCatalog } from './support/repository-fixtures.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const textFile = /\.(ts|tsx|css|md|html|json|txt)$/;

const ignored = new Set(
  execFileSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
    .map((entry) => join(root, entry.replace(/\/$/, ''))),
);

function files(path: string, found: string[] = []): string[] {
  if (!existsSync(path)) return found;
  if (!statSync(path).isDirectory()) {
    if (textFile.test(path)) found.push(path);
    return found;
  }
  for (const entry of readdirSync(path)) {
    if (entry === 'node_modules' || ignored.has(join(path, entry))) continue;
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
    ...[...terms].map((term) => new RegExp(/^\d+$/.test(term) ? `(?<![\\w.])#?${term}(?![\\w.])` : `(?<![\\w-])${escape(term)}(?![\\w-])`, 'i')),
    /\bdemo\b/i,
    /\bsample (repositor(y|ies)|data)\b/i,
  ];
  const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  const topLevel = new Set(tracked.map((path) => path.split('/')[0]!));
  const skipped = new Set(['tests', 'package-lock.json']);
  const targets = [...new Set(['src', 'README.md', 'docs', 'index.html', ...[...topLevel].filter((name) => !skipped.has(name))])].flatMap((name) => files(join(root, name)));
  const hits: string[] = [];
  for (const file of targets) {
    const text = readFileSync(file, 'utf8');
    for (const pattern of patterns) if (pattern.test(text)) hits.push(`${relative(root, file)}: ${pattern.source}`);
  }
  deepStrictEqual(hits, []);
});
