import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { redactByRules } from '../src/server/chat/screen.ts';
import { toolTranscriptArguments } from '../src/server/chat/tools.ts';

test('local masking distinguishes supported credential formats from ordinary code identifiers', () => {
  const value = 'fixture0123456789';
  for (const prefix of ['sk-', 'sk_', 'pk-', 'pk_', 'ghp_', 'ghu_', 'github_pat_', 'xoxb-', 'AKIA', 'ASIA']) {
    strictEqual(redactByRules(prefix + value), '[secret]', prefix);
  }
  for (const identifier of ['skipUnchangedFiles', 'skipInitialRender', 'pkgConfiguration', 'versions.v2025.1234567890.2']) {
    strictEqual(redactByRules(identifier), identifier);
  }
  strictEqual(redactByRules('Call +1 202-555-0146.'), 'Call [phone].');
});

test('tool transcripts use the decoded allowed fields without echoing extra properties or invalid arguments', () => {
  const args = String.raw`{"query":"where is dev\u0040example.test", "extra":"not an input"}`;
  deepStrictEqual(JSON.parse(toolTranscriptArguments('search_code', args)), { query: 'where is [email]' });
  deepStrictEqual(JSON.parse(toolTranscriptArguments('read_source', '{"path":"src/lib.ts","start_line":2,"end_line":4}')),
    { path: 'src/lib.ts', start_line: 2, end_line: 4 });
  strictEqual(toolTranscriptArguments('search_code', '{'), '{}');
});
