import { deepStrictEqual, equal, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { buildGraph3d, fileId, directoryId, graph3dLimits } from '../src/client/graph-3d.ts';
import { coverageNotes } from '../src/client/map-coverage.ts';
import { collectRepositorySample, type RepositoryFileSample, type TreeLevel } from '../src/client/repository-graph.ts';

const fullTree: RepositoryFileSample = { files: [], unvisitedDirectories: 0, unreadDirectories: 0, omittedEntries: 0, fileLimitReached: false };
const many = (count: number, folder: string) => Array.from({ length: count }, (_, i) => `${folder}/f${String(i).padStart(3, '0')}.ts`);

test('known PR paths beyond both display limits never return as neutral branch context', () => {
  const changed = many(201, 'changed'), impacted = many(101, 'impact');
  const repositoryFiles = [...changed, ...impacted, 'other.ts'];
  const graph = buildGraph3d({
    files: [...changed, changed[0]].map(path => ({ path, status: 'M' })),
    impacted: [changed[0], ...impacted, impacted[0]],
    repositoryFiles, impactEdges: [
      { from: changed[0], to: impacted[0] }, { from: changed[200], to: impacted[100] },
      { from: changed[200], to: impacted[100] },
    ],
  });
  const status = new Map(graph.nodes.filter(n => n.kind === 'file').map(n => [n.path, n.status]));
  equal(status.get(changed[0]), 'changed');
  equal(status.get(impacted[0]), 'impacted');
  equal(status.get('other.ts'), 'other');
  ok(!status.has(changed[200]) && !status.has(impacted[100]));
  equal(graph.omittedFiles, 1);
  deepStrictEqual(graph.coverage, {
    changed: { shown: 200, total: 201 }, dependents: { shown: 100, total: 101 },
    context: { shown: 1, total: 1 }, references: { shown: 1, total: 2 },
  });
  const notes = coverageNotes(fullTree, graph.coverage);
  ok(notes.some(note => note.includes('200 of 201'))); ok(notes.some(note => note.includes('100 of 101')));
  ok(notes.some(note => note.includes('1 of 2 cross-file')));
});

test('top-level folders belong to their actual cluster; a real root file alone creates the root group', () => {
  const graph = buildGraph3d({ files: [], repositoryFiles: ['src/n/file.ts'] });
  deepStrictEqual(graph.clusters.map(cluster => cluster.name), ['src']);
  for (const id of [directoryId('src'), directoryId('src/n'), fileId('src/n/file.ts')]) {
    equal(graph.clusters[graph.nodes.find(node => node.id === id)!.cluster].name, 'src');
  }
});

test('rendering caps apply to actual unique cross-file links and report what is left out', () => {
  const paths = many(66, 'src');
  const graph = buildGraph3d({ files: [], repositoryFiles: paths, impactEdges: paths.flatMap(from => paths.map(to => ({from, to}))) });
  equal(graph.edges.length, graph3dLimits.edges);
  equal(graph.coverage.references.total, 66 * 65);
  equal(graph.coverage.references.shown, graph3dLimits.edges - paths.length);
});

test('a missing root fails; unread subtrees and server pagination cannot produce a complete sample', async () => {
  await rejects(collectRepositorySample(async () => undefined));
  const sample = await collectRepositorySample(async path => {
    if (path) throw new Error('No local tree');
    return { entries: [{ path: 'sub', kind: 'directory' }, { path: 'README', kind: 'file' }], omitted: 2 };
  });
  deepStrictEqual(sample, { ...fullTree, files: ['README'], omittedEntries: 2, unreadDirectories: 1 });
  const clean = buildGraph3d({ files: [] }).coverage;
  equal(coverageNotes(fullTree, clean).length, 0);
  deepStrictEqual(coverageNotes(sample, clean), ['1 folder could not be read.', '2 entries not returned in the folder listings.']);
  const aborted = new DOMException('Cancelled', 'AbortError');
  await rejects(collectRepositorySample(async path => { if (path) throw aborted; return { entries: [{path: 'nested', kind: 'directory'}], omitted: 0 }; }), { name: 'AbortError' });
});

test('exactly filling a file budget is not truncation; unvisited subtrees are not known file counts', async () => {
  const limits = { files: 1, requests: 2, parallel: 1 };
  const file = { path: 'one', kind: 'file' as const };
  const read = (entries: TreeLevel['entries']) => collectRepositorySample(async () => ({ entries, omitted: 0 }), limits);
  deepStrictEqual(await read([file]), { ...fullTree, files: ['one'] });
  equal((await read([file, { path: 'other', kind: 'file' }])).fileLimitReached, true);
  const sample = await read([{ path: 'sub', kind: 'directory' }, file]);
  equal(sample.unvisitedDirectories, 1); equal(sample.fileLimitReached, false);
});
