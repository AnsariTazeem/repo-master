import { deepStrictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { buildRevisionPool } from '../src/server/retrieval/evidence.ts';
import { openStore } from '../src/server/store/store.ts';

const base = { repository: 'acme/app', question: 'Where does the upload retry?' };

test('a revision pool is unavailable for a malformed revision', async () => {
  const result = await buildRevisionPool({ ...base, revision: 'main', repositoryPath: '/tmp/none' });
  deepStrictEqual(result, { state: 'unavailable', reason: 'The revision must be a full lowercase commit ID' });
});

test('a revision pool is unavailable for a revision that was not indexed', async (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const result = await buildRevisionPool({ ...base, graph: store.graph, revision: 'a'.repeat(40), repositoryPath: '/tmp/none' });
  deepStrictEqual(result, { state: 'unavailable', reason: 'This revision has not been indexed.' });
});
