import { strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { isLinkedTarget, linkedRepositoryUrl } from '../src/client/linked-repository.ts';

test('a workspace link offers only the canonical GitHub target, never its other route state', () => {
  strictEqual(linkedRepositoryUrl({ repository: 'Acme/app' }), 'https://github.com/Acme/app');
  strictEqual(linkedRepositoryUrl({ repository: 'Acme/app', merge: 17, report: 'diff', path: 'src/index.ts' }), 'https://github.com/Acme/app/pull/17');
  strictEqual(linkedRepositoryUrl(), undefined);
  for (const repository of ['https://github.com/acme/app', 'not-a-repo', 'acme/..', 'acme/app?token=ignored', 'acme/app#ignored', 'acme/app/pull/2', 'acme/app ', 'acme/app.git']) {
    strictEqual(linkedRepositoryUrl({ repository }), undefined);
  }
  for (const merge of [0, -1, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    strictEqual(linkedRepositoryUrl({ repository: 'Acme/app', merge }), undefined);
  }
});

test('only accepting the exact requested repository and PR can reuse its report or selected file', () => {
  const target = { repository: 'Acme/app', merge: 17 };
  strictEqual(isLinkedTarget(target, 'acme/App', 17), true);
  strictEqual(isLinkedTarget(target, 'acme/app'), false);
  strictEqual(isLinkedTarget(target, 'other/app', 17), false);
  strictEqual(isLinkedTarget(target, 'acme/app', 18), false);
  strictEqual(isLinkedTarget({ repository: 'acme/app' }, 'acme/app', 17), false);
  strictEqual(isLinkedTarget({ repository: 'acme/app' }, 'Acme/app'), true);
  strictEqual(isLinkedTarget(undefined, 'acme/app'), false);
});
