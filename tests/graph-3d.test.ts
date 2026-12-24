import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import type { ChangedPath } from '../src/server/git/landed-changes.ts';
import {
  bfsDistances,
  buildGraph3d,
  clusterColor,
  directoryId,
  fileId,
  focusNeighbourhood,
  frameDistance,
  initialCameraPosition,
  patchLineCounts,
  graph3dLimits,
  nodeSize,
  statusColors,
  visibleEdges,
  visibleNodeIds,
} from '../src/client/graph-3d.ts';
import { prefersReducedMotion, webglAvailable } from '../src/client/webgl.ts';

const files: ChangedPath[] = [
  { status: 'M', path: 'apps/meteor/client/room.ts' },
  { status: 'A', path: 'apps/meteor/client/hooks/useRoom.ts' },
  { status: 'D', path: 'packages/core/old.ts' },
  { status: 'M', path: 'packages/core/index.ts' },
  { status: 'A', path: '.changeset/notes.md' },
  { status: 'A', path: 'README.md' },
];
const impacted = ['packages/ui/panel.tsx', 'packages/core/index.ts'];
const impactEdges = [
  { from: 'packages/core/index.ts', to: 'packages/ui/panel.tsx' },
  { from: 'packages/core/index.ts', to: 'packages/ui/panel.tsx' },
  { from: 'packages/core/index.ts', to: 'missing.ts' },
];

test('the same input gives the same positions', () => {
  const first = buildGraph3d({ files, impacted, impactEdges });
  const second = buildGraph3d({ files: [...files].reverse(), impacted, impactEdges });
  deepStrictEqual(first.nodes.map((node) => [node.id, node.position]), second.nodes.map((node) => [node.id, node.position]));
  deepStrictEqual(first.clusters, second.clusters);
});

test('every node lies inside the bounds and has finite coordinates', () => {
  const many = Array.from({ length: 400 }, (_, index): ChangedPath => ({ status: 'M', path: `pkg${index % 7}/dir${index % 11}/file${index}.ts` }));
  for (const graph of [buildGraph3d({ files }), buildGraph3d({ files: many })]) {
    for (const node of graph.nodes) {
      ok(node.position.every(Number.isFinite), node.id);
      ok(Math.hypot(...node.position) <= graph3dLimits.radius, node.id);
    }
  }
});

test('the graph stays within the node limits', () => {
  const many = Array.from({ length: 900 }, (_, index): ChangedPath => ({ status: 'A', path: `a${index % 40}/b${index % 13}/c${index}.ts` }));
  const graph = buildGraph3d({ files: many, impacted: many.map((file) => `x/${file.path}`) });
  ok(graph.nodes.length <= graph3dLimits.nodes);
  ok(graph.nodes.filter((node) => node.kind === 'file' && node.status !== 'impacted').length <= graph3dLimits.files);
  ok(graph.omittedFiles >= 700);
});

test('files group into clusters by top-level directory', () => {
  const graph = buildGraph3d({ files, impacted });
  deepStrictEqual(graph.clusters.map((cluster) => cluster.name), ['', '.changeset', 'apps', 'packages']);
  const cluster = (path: string) => graph.clusters[graph.nodes.find((node) => node.id === fileId(path))!.cluster].name;
  equal(cluster('apps/meteor/client/room.ts'), 'apps');
  equal(cluster('packages/ui/panel.tsx'), 'packages');
  equal(cluster('README.md'), '');
  equal(new Set(graph.clusters.map((entry) => entry.color)).size, graph.clusters.length);
});

test('node status comes from the inventory and impact data', () => {
  const graph = buildGraph3d({ files, impacted });
  const status = (path: string) => graph.nodes.find((node) => node.id === fileId(path))!.status;
  equal(status('apps/meteor/client/room.ts'), 'changed');
  equal(status('apps/meteor/client/hooks/useRoom.ts'), 'added');
  equal(status('packages/core/old.ts'), 'deleted');
  equal(status('packages/ui/panel.tsx'), 'impacted');
  equal(status('packages/core/index.ts'), 'changed');
  equal(graph.nodes.find((node) => node.id === directoryId('apps'))!.status, 'other');
  deepStrictEqual(statusColors, { changed: '#ef4444', added: '#22c55e', impacted: '#f59e0b', deleted: '#6b7280' });
  ok(/^#[0-9a-f]{6}$/.test(clusterColor(5)));
});

test('cluster names stay readable on the dark scene for every hue', () => {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((at) => {
      const unit = parseInt(hex.slice(at, at + 2), 16) / 255;
      return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const scene = luminance('#0a0a0a');
  const graph = buildGraph3d({ files: Array.from({ length: 24 }, (_, index) => ({ path: `folder${index}/file.ts`, status: 'M' as const })) });
  ok(graph.clusters.length >= 24);
  for (const cluster of graph.clusters) {
    ok((luminance(cluster.labelColor) + 0.05) / (scene + 0.05) >= 4.5, `${cluster.label} ${cluster.labelColor}`);
  }
});

test('edges link directories to their children and impact edges need both ends', () => {
  const graph = buildGraph3d({ files, impacted, impactEdges });
  const parents = graph.edges.filter((edge) => edge.kind === 'parent');
  ok(parents.some((edge) => edge.from === directoryId('apps/meteor/client') && edge.to === fileId('apps/meteor/client/room.ts')));
  ok(parents.some((edge) => edge.from === directoryId('apps') && edge.to === directoryId('apps/meteor')));
  deepStrictEqual(graph.edges.filter((edge) => edge.kind === 'impact'), [
    { from: fileId('packages/core/index.ts'), to: fileId('packages/ui/panel.tsx'), kind: 'impact' },
  ]);
});

test('status filters hide nodes and the edges that touch them', () => {
  const graph = buildGraph3d({ files, impacted, impactEdges });
  const visible = visibleNodeIds(graph, new Set(['deleted', 'impacted']));
  ok(!visible.has(fileId('packages/core/old.ts')));
  ok(!visible.has(fileId('packages/ui/panel.tsx')));
  ok(visible.has(fileId('README.md')));
  ok(visible.has(directoryId('apps')));
  equal(visibleEdges(graph, visible, { impact: true }).filter((edge) => edge.kind === 'impact').length, 0);
  const all = visibleNodeIds(graph, new Set());
  equal(visibleEdges(graph, all, { impact: true }).filter((edge) => edge.kind === 'impact').length, 1);
  equal(visibleEdges(graph, all, { impact: false }).filter((edge) => edge.kind === 'impact').length, 0);
});

test('breadth-first distances count edges from the focused node', () => {
  const graph = buildGraph3d({ files, impacted, impactEdges });
  const distances = bfsDistances(graph.edges, fileId('packages/core/index.ts'));
  equal(distances.get(fileId('packages/core/index.ts')), 0);
  equal(distances.get(directoryId('packages/core')), 1);
  equal(distances.get(fileId('packages/ui/panel.tsx')), 1);
  equal(distances.get(fileId('packages/core/old.ts')), 2);
  equal(distances.get(fileId('README.md')), undefined);
  deepStrictEqual(
    [...focusNeighbourhood(graph.edges, fileId('packages/core/index.ts'))].sort(),
    [directoryId('packages/core'), fileId('packages/core/index.ts'), fileId('packages/ui/panel.tsx')].sort(),
  );
  equal(focusNeighbourhood(graph.edges, undefined).size, 0);
});

test('node size grows with lines changed and is clamped', () => {
  equal(nodeSize(undefined), 0.6);
  ok(nodeSize(10) < nodeSize(1000));
  equal(nodeSize(10_000_000), 1.6);
  const graph = buildGraph3d({ files, lines: new Map([['README.md', 500]]) });
  equal(graph.nodes.find((node) => node.id === fileId('README.md'))!.size, nodeSize(500));
});

test('camera helpers frame the graph and count patch lines', () => {
  const [x, y, z] = initialCameraPosition(40);
  ok(Math.hypot(x, y, z) > 40);
  deepStrictEqual(frameDistance([]), { center: [0, 0, 0], distance: 20 });
  const framed = frameDistance([[0, 0, 0], [10, 0, 0]]);
  deepStrictEqual(framed.center, [5, 0, 0]);
  ok(framed.distance > 14);
  deepStrictEqual(
    patchLineCounts([{ lines: [{ kind: 'add' }, { kind: 'context' }, { kind: 'remove' }, { kind: 'add' }] }, { lines: [{ kind: 'remove' }] }]),
    { added: 2, removed: 2 },
  );
});

test('WebGL is reported unavailable outside a browser', () => {
  equal(webglAvailable(), false);
  equal(prefersReducedMotion(), false);
});

import { filterNodeIds, highlightedIds, languageOf, presentStatuses } from '../src/client/graph-3d.ts';
import { collectRepositorySample } from '../src/client/repository-graph.ts';

const repoFiles = ['README.md', 'apps/meteor/client/room.ts', 'apps/meteor/server/boot.ts', 'packages/core/index.ts', 'packages/ui/panel.tsx', 'packages/ui/theme.css'];

test('repository files show as other and keep their place when a pull request highlights some of them', () => {
  const whole = buildGraph3d({ files: [], repositoryFiles: repoFiles });
  ok(whole.nodes.filter((node) => node.kind === 'file').every((node) => node.status === 'other'));
  const landed = buildGraph3d({ files: [{ status: 'M', path: 'packages/core/index.ts' }], impacted: ['packages/ui/panel.tsx'], repositoryFiles: repoFiles });
  const status = (id: string) => landed.nodes.find((node) => node.id === id)?.status;
  equal(status(fileId('packages/core/index.ts')), 'changed');
  equal(status(fileId('packages/ui/panel.tsx')), 'impacted');
  equal(status(fileId('README.md')), 'other');
  deepStrictEqual(
    whole.nodes.map((node) => [node.id, node.position]),
    landed.nodes.map((node) => [node.id, node.position]),
  );
  deepStrictEqual([...highlightedIds(landed)].sort(), [fileId('packages/core/index.ts'), fileId('packages/ui/panel.tsx')]);
  deepStrictEqual(presentStatuses(whole), ['other']);
  deepStrictEqual(presentStatuses(landed), ['changed', 'impacted', 'other']);
});

test('filters hide nodes by status, language and folder', () => {
  const graph = buildGraph3d({ files: [{ status: 'M', path: 'packages/core/index.ts' }], repositoryFiles: repoFiles });
  const ids = (filters: Parameters<typeof filterNodeIds>[1]) => filterNodeIds(graph, filters);
  ok(!ids({ statuses: new Set(['changed']) }).has(fileId('packages/core/index.ts')));
  ok(ids({ statuses: new Set(['changed']) }).has(fileId('README.md')));
  ok(!ids({ languages: new Set(['css']) }).has(fileId('packages/ui/theme.css')));
  ok(!ids({ folders: new Set(['apps']) }).has(fileId('apps/meteor/client/room.ts')));
  ok(!ids({ folders: new Set(['apps']) }).has(directoryId('apps/meteor')));
  equal(ids({}).size, graph.nodes.length);
  equal(languageOf('a/b/Makefile'), '');
  equal(languageOf('a/b/x.TS'), 'ts');
});

test('the repository crawl reads folders breadth first within its limits', async () => {
  const tree: Record<string, { path: string; kind: 'directory' | 'file' }[]> = {
    '': [{ path: 'a', kind: 'directory' }, { path: 'z.md', kind: 'file' }],
    a: [{ path: 'a/b', kind: 'directory' }, { path: 'a/one.ts', kind: 'file' }],
    'a/b': [{ path: 'a/b/two.ts', kind: 'file' }],
  };
  const read = async (directory: string) => ({ entries: tree[directory], omitted: 0 });
  deepStrictEqual((await collectRepositorySample(read)).files, ['a/b/two.ts', 'a/one.ts', 'z.md']);
  deepStrictEqual((await collectRepositorySample(read, { requests: 2, files: 10, parallel: 1 })).files, ['a/one.ts', 'z.md']);
  deepStrictEqual((await collectRepositorySample(read, { requests: 9, files: 1, parallel: 1 })).files, ['z.md']);
});

test('the frame key changes once the highlighted files are known', async () => {
  const { highlightKey } = await import('../src/client/graph-3d.ts');
  equal(highlightKey(undefined, new Set(['a'])), '');
  const before = highlightKey(7, new Set());
  const after = highlightKey(7, new Set(['file:a', 'file:b']));
  ok(before !== after);
  equal(after, highlightKey(7, new Set(['file:b', 'file:a'])));
});

test('the flat layout holds the same nodes on one plane, with a ring around every cluster', () => {
  const many = Array.from({ length: 300 }, (_, index): ChangedPath => ({ status: 'M', path: `pkg${index % 7}/dir${index % 11}/file${index}.ts` }));
  const graph = buildGraph3d({ files: many });
  for (const node of graph.nodes) {
    ok(node.flat.every(Number.isFinite), node.id);
    equal(node.flat[2], 0);
    ok(Math.hypot(...node.flat) <= graph3dLimits.flatRadius, node.id);
  }
  ok(new Set(graph.nodes.map((node) => node.flat.join())).size > graph.nodes.length * 0.95, 'nodes do not stack on one point');
  graph.clusters.forEach((cluster, index) => {
    ok(cluster.ring.radius > 0);
    for (const node of graph.nodes.filter((candidate) => candidate.cluster === index)) {
      ok(Math.hypot(node.flat[0] - cluster.ring.center[0], node.flat[1] - cluster.ring.center[1]) <= cluster.ring.radius, node.id);
    }
  });
});

test('a repository of over a thousand files fills the graph up to its node limit', () => {
  const many = Array.from({ length: 1200 }, (_, index) => `p${index % 9}/d${index % 31}/f${index}.ts`);
  const graph = buildGraph3d({ files: [], repositoryFiles: many });
  ok(graph.nodes.length > 900 && graph.nodes.length <= graph3dLimits.nodes);
  ok(graph.nodes.every((node) => node.position.every(Number.isFinite) && node.flat.every(Number.isFinite)));
});
