import { deepStrictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import type { FilePatchResponse } from '../src/client/api.ts';
import { hunkSourceLinks } from '../src/client/hunk-source.ts';
import { parseHunks } from '../src/server/merges/file-patch.ts';

const repository = { id: 'acme/app', owner: 'acme', name: 'app' };
const merge = { number: 7, before: 'a'.repeat(40), landed: 'b'.repeat(40) };
const path = 'notes/guide.md';
const patch = (status: 'A' | 'D' | 'M' | 'T', text: string): Extract<FilePatchResponse, { state: 'available' }> => ({
  state: 'available', status, repository: repository.id, merge: merge.number, path,
  comparison: { before: merge.before, landed: merge.landed },
  hunks: parseHunks(text),
});

test('added and deleted hunk sides open only existing source lines', () => {
  const added = patch('A', '@@ -0,0 +1,2 @@\n+First\n+Second\n');
  deepStrictEqual(hunkSourceLinks(repository, { ...merge, basis: 'submitted-patch' }, path, added, 0), [{
    label: 'Submitted head', href: 'https://github.com/acme/app/blob/' + merge.landed + '/' + path + '#L1-L2', start: 1, end: 2,
  }]);
  const removed = patch('D', '@@ -1 +0,0 @@\n-First\n');
  deepStrictEqual(hunkSourceLinks(repository, merge, path, removed, 0), [{
    label: 'Before', href: 'https://github.com/acme/app/blob/' + merge.before + '/' + path + '#L1', start: 1, end: 1,
  }]);
});

test('linked commits and type changes are not represented as source-line ranges', () => {
  const linked = '@@ -1 +1 @@\n-Subproject commit ' + merge.before + '\n+Subproject commit ' + merge.landed + '\n';
  deepStrictEqual(hunkSourceLinks(repository, merge, path, patch('M', linked), 0), []);
  deepStrictEqual(hunkSourceLinks(repository, merge, path, patch('T', '@@ -1 +1 @@\n-Old\n+New\n'), 0), []);
});
