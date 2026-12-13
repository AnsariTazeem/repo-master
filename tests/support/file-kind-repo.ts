import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import type { RepositoryRecord } from '../../src/server/repositories/catalog.ts';

type Files = Record<string, string | Buffer>;

const lock = (react: string) => JSON.stringify({ name: 'shop', lockfileVersion: 3, packages: { '': { name: 'shop' }, 'node_modules/react': { version: react }, 'node_modules/loose-envify': { version: '1.4.0' } } }, null, 2) + '\n';
const manifest = (react: string, script: string) =>
  JSON.stringify({ name: 'shop', version: '1.0.0', scripts: { build: script }, dependencies: { react }, devDependencies: { typescript: '5.9.3' } }, null, 2) + '\n';
const workflow = (command: string) => `name: ci\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Install\n        run: npm ci\n      - name: Test\n        run: ${command}\n`;

export const baseFiles: Files = {
  'package.json': manifest('18.2.0', 'tsc'),
  'package-lock.json': lock('18.2.0'),
  'README.md': '# Shop\n\n## Usage\n\nRun it.\n',
  'config.yml': 'name: shop\nretries: 1\n',
  '.github/workflows/ci.yml': workflow('npm test'),
  'src/util.ts': 'export function price(value: number) {\n  return value;\n}\n',
  'src/Card.tsx': "import './card.css';\nimport settings from './settings.json';\nimport { price } from './util.ts';\n\nexport function Card() {\n  return price(settings.base);\n}\n",
  'src/card.css': '.card {\n  color: red;\n}\n',
  'src/settings.json': '{\n  "base": 1,\n  "currency": "USD"\n}\n',
  'src/styles/_vars.scss': '$gap: 4px;\n',
  'src/styles/theme.scss': "@use 'vars';\n\n.theme {\n  margin: vars.$gap;\n}\n",
  'src/logo.png': Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]),
  'public/index.html': '<html>\n<body>\n<script src="./main.js"></script>\n</body>\n</html>\n',
  'public/main.js': "console.log('start');\n",
};

/** Merged pull requests that change every common kind of file, only docs and config, and Ruby and C# files. */
export const kindMerges = {
  mixed: 1,
  docsAndConfig: 2,
  otherLanguages: 3,
} as const;

/** A throwaway repository at `<root>/acme/app.git` with three merges. */
export function createFileKindRepo(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-kinds-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'acme', 'app.git');
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();
  git('init', '-q');
  const commit = (files: Files) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  const base = commit(baseFiles);
  const mixed = commit({
    'src/util.ts': 'export function price(value: number) {\n  return value * 2;\n}\n',
    'src/card.css': '.card {\n  color: blue;\n}\n.card-title {\n  --gap: 8px;\n}\n',
    'src/settings.json': '{\n  "base": 2,\n  "currency": "USD",\n  "tax": 0.2\n}\n',
    'src/styles/_vars.scss': '$gap: 8px;\n',
    'public/main.js': "console.log('started');\n",
    'public/index.html': '<html>\n<body>\n<form><input name="email" id="email"></form>\n<script src="./main.js"></script>\n</body>\n</html>\n',
    'config.yml': 'name: shop\nretries: 3\n',
    'README.md': '# Shop\n\n## Usage\n\nRun it twice.\n',
    'src/logo.png': Buffer.from([137, 80, 78, 71, 0, 1, 2, 3, 4, 5, 6, 7]),
    'package.json': manifest('18.3.1', 'tsc --noEmit'),
    'package-lock.json': lock('18.3.1'),
  });
  // Each merge starts from its own commit, as merges of unrelated branches do.
  const beforeDocs = commit({ 'NOTES.txt': 'between merges\n' });
  const docs = commit({
    'README.md': '# Shop\n\n## Usage\n\nRun it twice.\n\n## Support\n\nAsk.\n',
    'config.yml': 'name: shop\nretries: 5\n',
    '.github/workflows/ci.yml': workflow('npm run check'),
  });
  const beforeOther = commit({ 'NOTES.txt': 'between merges again\n' });
  const other = commit({ 'lib/report.rb': 'puts "report"\n', 'Tool/Program.cs': 'class Program {}\n' });
  const repository: RepositoryRecord = {
    owner: 'acme',
    name: 'app',
    defaultBranch: 'main',
    merges: [
      [kindMerges.mixed, base, mixed],
      [kindMerges.docsAndConfig, beforeDocs, docs],
      [kindMerges.otherLanguages, beforeOther, other],
    ].map(([number, before, landed]) => ({ number: number as number, url: `https://github.com/acme/app/pull/${number}`, before: before as string, landed: landed as string })),
  };
  return { root, catalog: [repository] };
}
