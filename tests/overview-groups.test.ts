import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { classifyPath, coverageStatement, groupFiles, sourceLanguage, type GroupId } from '../src/server/analysis/overview/groups.ts';

const expectations: Array<[GroupId, string[]]> = [
  ['source', ['apps/meteor/client/views/room/hooks/useOpenRoom.ts', 'pkg/cmd/main.go', 'lib/tool.py', 'web/app.css']],
  ['tests', ['src/a.test.ts', 'src/a.spec.tsx', 'pkg/run_test.go', 'tests/helpers.ts', 'app/__tests__/x.js', 'tests/data.json', 'tests/test_models.py']],
  ['docs', ['README.md', 'docs/guide.md', 'docs/images/flow.png', 'notes.txt', 'CHANGELOG']],
  ['config', ['package.json', '.github/workflows/ci.yml', 'tsconfig.base.json', 'vite.config.ts', '.gitignore', 'Dockerfile', 'deploy/values.yaml']],
  ['changesets', ['.changeset/short-mice-cover.md', '.changeset/config.json']],
  ['generated', ['package-lock.json', 'go.sum', 'src/__snapshots__/a.snap', 'dist/app.js', 'public/app.min.js', 'api/types.pb.go', 'src/schema.generated.ts']],
  ['other', ['assets/logo.png', 'data/blob.bin', 'LICENSE_NOTICE.pdf']],
];

for (const [group, paths] of expectations) {
  test(`classifies ${group} paths`, () => {
    for (const path of paths) strictEqual(classifyPath(path), group, path);
  });
}

test('changeset and test rules win over docs and source rules', () => {
  strictEqual(classifyPath('.changeset/readme.md'), 'changesets');
  strictEqual(classifyPath('docs/example.test.ts'), 'tests');
});

test('groups files in reading order and keeps each path in one group', () => {
  const files = [
    { status: 'M', path: 'src/b.ts' },
    { status: 'A', path: '.changeset/x.md' },
    { status: 'M', path: 'src/a.ts' },
    { status: 'M', path: 'README.md' },
    { status: 'M', path: 'src/a.test.ts' },
  ];
  const groups = groupFiles(files);
  deepStrictEqual(groups.map((group) => `${group.id}:${group.count}`), ['source:2', 'tests:1', 'docs:1', 'changesets:1']);
  deepStrictEqual(groups[0].files.map((file) => file.path), ['src/a.ts', 'src/b.ts']);
  strictEqual(groups.reduce((sum, group) => sum + group.count, 0), files.length);
  deepStrictEqual(groupFiles([]), []);
});

test('names the language of a source path', () => {
  strictEqual(sourceLanguage('a/b.tsx'), 'TypeScript');
  strictEqual(sourceLanguage('cmd/main.go'), 'Go');
  strictEqual(sourceLanguage('x.zig'), 'ZIG');
});

test('coverage sentence for a fully indexed change', () => {
  const coverage = coverageStatement({ changedFiles: 3, sourceFiles: 2, analyzedFiles: 2, unanalyzed: [] });
  strictEqual(coverage.state, 'full');
  strictEqual(coverage.sentence, 'Analyzed symbols in all 2 changed source files. All 3 files are listed from the Git comparison.');
});

test('coverage sentence when no source file changed', () => {
  const coverage = coverageStatement({ changedFiles: 1, sourceFiles: 0, analyzedFiles: 0, unanalyzed: [] });
  strictEqual(coverage.state, 'full');
  strictEqual(coverage.sentence, 'No source files changed, so there were no symbols to analyze. The 1 changed file is listed from the Git comparison.');
});

test('coverage sentence for a partly indexed change names what was skipped', () => {
  const coverage = coverageStatement({
    changedFiles: 6,
    sourceFiles: 4,
    analyzedFiles: 2,
    unanalyzed: [
      { language: 'Go', count: 1, cause: 'language' },
      { language: 'TypeScript', count: 1, cause: 'index' },
    ],
  });
  strictEqual(coverage.state, 'partial');
  strictEqual(
    coverage.sentence,
    'Analyzed symbols in 2 of 4 changed source files. Not analyzed: Go symbol coverage is unavailable (1 file); 1 file of TypeScript had no index entry. All 6 files are listed from the Git comparison.',
  );
});

test('coverage sentence when nothing was indexed', () => {
  const language = coverageStatement({ changedFiles: 4, sourceFiles: 2, analyzedFiles: 0, unanalyzed: [{ language: 'Go', count: 2, cause: 'language' }] });
  strictEqual(language.state, 'missing');
  strictEqual(language.sentence, 'No symbols were analyzed: Go symbol coverage is unavailable (2 files). All 4 files are listed from the Git comparison.');

  const index = coverageStatement({ changedFiles: 2, sourceFiles: 2, analyzedFiles: 0, unanalyzed: [] });
  strictEqual(index.state, 'missing');
  strictEqual(index.sentence, 'No symbols were analyzed: no index is available. All 2 files are listed from the Git comparison.');
});
