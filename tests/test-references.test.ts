import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { runGit } from '../src/server/git/run-git.ts';
import { isTestPath } from '../src/server/retrieval/evidence.ts';
import { clearTestReferenceCache, findTestReferences } from '../src/server/retrieval/test-references.ts';
import { createRevision } from './git-fixture.ts';

const files = {
  'src/widget.ts': 'export function renderWidget() {}\n',
  'src/use.ts': 'renderWidget();\n',
  'tests/widget.test.ts': 'renderWidget();\n',
  'tests/other.test.ts': 'nothing here\n',
  'lib/thing.spec.ts': 'renderWidget(1);\n',
};

function recordingGit() {
  const calls: string[][] = [];
  const git: typeof runGit = (repository, args, options) => {
    calls.push(args);
    return runGit(repository, args, options);
  };
  return { calls, git };
}

test('searches only test paths', async (context) => {
  clearTestReferenceCache();
  const revision = createRevision(files);
  context.after(revision.remove);
  const { calls, git } = recordingGit();
  const result = await findTestReferences(revision.dir, revision.commit, ['renderWidget'], isTestPath, git);
  deepStrictEqual(result, { ok: true, paths: ['lib/thing.spec.ts', 'tests/widget.test.ts'] });
  const grep = calls.find((args) => args[0] === 'grep')!;
  const searched = grep.slice(grep.indexOf('--') + 1);
  deepStrictEqual(searched.sort(), ['lib/thing.spec.ts', 'tests/other.test.ts', 'tests/widget.test.ts']);
});

test('returns the cached result without running Git again', async (context) => {
  clearTestReferenceCache();
  const revision = createRevision(files);
  context.after(revision.remove);
  const { calls, git } = recordingGit();
  const first = await findTestReferences(revision.dir, revision.commit, ['renderWidget'], isTestPath, git);
  const used = calls.length;
  strictEqual(used > 0, true);
  const second = await findTestReferences(revision.dir, revision.commit, ['renderWidget'], isTestPath, git);
  deepStrictEqual(second, first);
  strictEqual(calls.length, used);
});

test('reports a failed search and does not cache it', async (context) => {
  clearTestReferenceCache();
  const revision = createRevision(files);
  context.after(revision.remove);
  const failing: typeof runGit = async () => {
    throw Object.assign(new Error('timed out'), { killed: true });
  };
  deepStrictEqual(await findTestReferences(revision.dir, revision.commit, ['renderWidget'], isTestPath, failing), { ok: false });
  const retry = await findTestReferences(revision.dir, revision.commit, ['renderWidget'], isTestPath);
  strictEqual(retry.ok, true);
});
