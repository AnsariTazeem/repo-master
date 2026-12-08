import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RepositoryRecord } from '../src/server/repositories/catalog.ts';
import { prepareExamples } from '../src/server/merges/prepare.ts';
import { openStore } from '../src/server/store/store.ts';
import { createRevision } from './git-fixture.ts';

test('fetches only when revisions are missing and indexes each merge once', async (context) => {
  const revision = createRevision({ 'src/a.ts': 'export const a = 1;\n' });
  context.after(revision.remove);
  const catalog: RepositoryRecord[] = [
    {
      owner: 'acme',
      name: 'app',
      defaultBranch: 'main',
      merges: [{ number: 1, url: 'https://example.com/1', before: revision.commit, landed: revision.commit }],
    },
  ];
  const gitRoot = mkdtempSync(join(tmpdir(), 'repo-master-prepare-'));
  context.after(() => rmSync(gitRoot, { recursive: true, force: true }));
  mkdirSync(join(gitRoot, 'acme'));
  symlinkSync(revision.dir, join(gitRoot, 'acme', 'app.git'));
  const store = openStore(':memory:', []);
  context.after(() => store.close());

  let present = false;
  const fetched: string[][] = [];
  const options = {
    catalog,
    gitRoot,
    graph: store.graph,
    hasRevision: () => present,
    fetch: (missing: RepositoryRecord[]) => {
      fetched.push(missing.map((repository) => repository.name));
      present = true;
    },
  };
  const run = () => prepareExamples(options);

  const first = await run();
  deepStrictEqual(fetched, [['app']]);
  deepStrictEqual(first, { fetchedRepositories: ['acme/app'], indexed: 1, alreadyIndexed: 0 });

  const second = await run();
  deepStrictEqual(fetched, [['app']]);
  deepStrictEqual(second, { fetchedRepositories: [], indexed: 0, alreadyIndexed: 1 });
  strictEqual(store.graph.findSnapshot({ repository: 'acme/app', commit: revision.commit })?.commit, revision.commit);
});
