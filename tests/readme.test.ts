import { ok } from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const readme = readFileSync('README.md', 'utf8');
const section = (title: string) => readme.split(/^## /m).find((part) => part.startsWith(`${title}\n`)) ?? '';

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sourceFiles(join(dir, entry.name)) : [join(dir, entry.name)],
  );
const code = [...sourceFiles('src'), ...sourceFiles('scripts')].map((file) => readFileSync(file, 'utf8')).join('\n');

test('every npm script in the README exists in package.json', () => {
  const scripts = Object.keys(JSON.parse(readFileSync('package.json', 'utf8')).scripts);
  const used = [...readme.matchAll(/npm run ([\w:-]+)/g)].map((match) => match[1]);
  ok(used.length > 0);
  for (const name of used) ok(scripts.includes(name), `missing script ${name}`);
});

test('every configuration variable is read in src or scripts', () => {
  const rows = section('Configuration').split('\n').filter((line) => line.startsWith('| `'));
  ok(rows.length > 0);
  for (const row of rows) {
    const name = row.match(/^\| `([A-Z_]+)`/)?.[1] ?? '';
    ok(new RegExp(`\\benv\\.${name}\\b`).test(code), `variable ${name} is not read`);
  }
});

test('every listed route exists in the server', () => {
  const app = sourceFiles('src/server/http/routes').map((file) => readFileSync(file, 'utf8')).join('\n');
  const routes = [...section('API').matchAll(/^- `(GET|POST) (\/[^`]+)`/gm)];
  ok(routes.length > 0);
  for (const [, method, path] of routes) {
    ok(new RegExp(`app\\.${method.toLowerCase()}[^]*?'${path.replace(/[/:]/g, '\\$&')}'`).test(app), `missing route ${method} ${path}`);
  }
});

test('the README stays general', () => {
  ok(!/demo|practice|hackathon|sample|mock/i.test(readme));
  const outsideTesting = readme.replace(section('Development and testing'), '');
  ok(!/Rocket\.Chat|cli\/cli/i.test(outsideTesting));
});
