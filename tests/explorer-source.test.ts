import { strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { explorerHeading, headRevision } from '../src/client/explorer-source.ts';

test('the heading names the default branch head or the selected PR', () => {
  const head = 'abc1234def5678abc1234def5678abc1234def56';
  strictEqual(explorerHeading({ branch: 'main', head }), 'main @ abc1234');
  strictEqual(explorerHeading({ branch: 'main', head, merge: 123 }), 'PR #123 landed revision');
  strictEqual(explorerHeading({ branch: 'main', merge: 123, landed: 'fedcba9876543210' }), 'PR #123 landed revision @ fedcba9');
  strictEqual(explorerHeading({ branch: 'main' }), 'main');
});

test('the head is the newest usable merge', () => {
  strictEqual(headRevision([]), undefined);
  strictEqual(headRevision([{ landed: 'a', status: 'failed' }, { landed: 'b' }]), 'b');
  strictEqual(headRevision([{ landed: 'a', status: 'queued' }]), undefined);
});
