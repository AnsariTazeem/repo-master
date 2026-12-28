import { createHash } from 'node:crypto';
import { commitPattern, runGit } from '../git/index.ts';

const maxObjectBytes = 1024 * 1024;
const maxBatchBytes = 4 * 1024 * 1024;
const maxObjects = 257;
const invalid = () => new Error('The exact commit header could not be verified.');
const readParents = (revision: string, raw: Buffer): string[] => {
  const digest = createHash(revision.length === 40 ? 'sha1' : 'sha256')
    .update('commit ' + raw.length + '\0').update(raw).digest('hex');
  if (digest !== revision) throw invalid();
  const fieldsEnd = raw.indexOf('\n\n');
  if (fieldsEnd < 0) throw invalid();
  const lines = raw.subarray(0, fieldsEnd).toString('latin1').split('\n');
  const object = (line: string, field: string) => {
    const id = line.slice(field.length + 1);
    if (!line.startsWith(field + ' ') || id.length !== revision.length || !commitPattern.test(id)) throw invalid();
    return id;
  };
  object(lines[0], 'tree');
  let i = 1;
  const parents: string[] = [];
  while (i < lines.length && lines[i].startsWith('parent ')) {
    const id = object(lines[i++], 'parent');
    if (id === revision || parents.includes(id) || parents.length >= 2) throw invalid();
    parents.push(id);
  }
  if (lines.slice(i).some(line => /^(?:tree|parent)(?:\s|$)/.test(line))) throw invalid();
  return parents;
};

/** Verify exact raw object payloads with bounded size/count prior to requesting their contents. */
export async function rawCommitParentMap(gitPath: string, revisions: string[], signal?: AbortSignal): Promise<Map<string, string[]>> {
  if (!revisions.length || revisions.length > maxObjects || new Set(revisions).size !== revisions.length ||
      revisions.some(id => !commitPattern.test(id))) throw invalid();
  const input = revisions.map(id => id + '\n').join('');
  const info = (await runGit(gitPath, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], {
    input, maxBuffer: revisions.length * 128, signal, timeout: 5000,
  })).toString('latin1').split('\n');
  if (info.pop() !== '' || info.length !== revisions.length) throw invalid();
  const sizes = info.map((row, i) => {
    const fields = row.split(' ');
    const n = Number(fields[2]);
    if (fields.length !== 3 || fields[0] !== revisions[i] || fields[1] !== 'commit' ||
        !Number.isSafeInteger(n) || n <= 0 || n > maxObjectBytes - 128 || fields[2] !== String(n)) throw invalid();
    return n;
  });
  const budget = sizes.reduce((n, size) => n + size + 128, 0);
  if (budget > maxBatchBytes) throw invalid();
  const bytes = await runGit(gitPath, ['cat-file', '--batch'], { input, signal, timeout: 5000, maxBuffer: budget });
  const parents = new Map<string, string[]>();
  let next = 0;
  for (let i = 0; i < revisions.length; i++) {
    const end = bytes.indexOf(10, next), size = sizes[i];
    if (end < 0 || bytes.subarray(next, end).toString('latin1') !== revisions[i] + ' commit ' + size) throw invalid();
    const tail = end + 1 + size;
    if (tail >= bytes.length || bytes[tail] !== 10) throw invalid();
    parents.set(revisions[i], readParents(revisions[i], bytes.subarray(end + 1, tail)));
    next = tail + 1;
  }
  if (next !== bytes.length) throw invalid();
  return parents;
}

/** Shallow revision traversal hides parents. Read the immutable object without network. */
export async function rawCommitParents(gitPath: string, revision: string, signal?: AbortSignal): Promise<string[]> {
  return (await rawCommitParentMap(gitPath, [revision], signal)).get(revision)!;
}
