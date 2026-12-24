import assert from 'node:assert/strict';
import test from 'node:test';
import { workspaceGraphLayouts, type Graph3d, type NodeStatus } from '../src/client/graph-3d.ts';
import { assignFolderFamilies, folderInk, folderNodeInk } from '../src/client/map-folder-identity.ts';
import { spatialInk } from '../src/client/map-spatial-material.ts';

const themes = ['light', 'dark'] as const;
const statuses = ['changed', 'added', 'deleted', 'impacted'] as const satisfies readonly NodeStatus[];

test('the inventory, not its order or currently visible nodes, defines folder families', () => {
  const names = ['src', 'tests', 'public', '__proto__', 'docs', 'constructor'];
  const a = assignFolderFamilies(['', ...names, 'src']);
  assert.deepEqual(a, assignFolderFamilies([...names].reverse()));
  assert.equal(a.get(''), -1);
  assert.equal(new Set(names.map(name => a.get(name))).size, 6);
  const many = assignFolderFamilies(Array.from({ length: 101 }, (_, i) => 'package-' + i));
  const counts = Array<number>(6).fill(0);
  for (const [name, index] of many) if (name) counts[index]++;
  assert.equal(counts.reduce((sum, count) => sum + count), 101);
  assert.equal(Math.max(...counts) - Math.min(...counts), 1);
});

const lightness = (color: string) => {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = Number.parseInt(color.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => (Math.max(lightness(a), lightness(b)) + 0.05) / (Math.min(lightness(a), lightness(b)) + 0.05);

test('family captions stay legible on both canvases, including root; unrelated context remains visible', () => {
  for (const theme of themes) {
    const background = spatialInk[theme].background;
    const families = [-1, 0, 1, 2, 3, 4, 5].map(i => folderInk(theme, i));
    for (const key of ['folder', 'file', 'label'] as const)
      assert.equal(new Set(families.map(f => f[key])).size, families.length);
    for (const tone of families) {
      assert.ok(contrast(tone.label, background) >= 4.5);
      assert.notEqual(tone.folder, tone.file);
      for (const fill of [tone.folder, tone.file, tone.mutedFolder, tone.mutedFile]) {
        assert.ok(contrast(fill, background) >= 3, theme + ' ' + fill);
        for (const status of statuses) assert.notEqual(fill, spatialInk[theme][status]);
      }
    }
    assert.equal(folderInk(theme, undefined), folderInk(theme, -1));
  }
});

test('semantic status overrides family on files, never promotes a directory to a changed file', () => {
  for (const theme of themes) for (const muted of [false, true]) for (const family of [-1, 0, 1, 2, 3, 4, 5]) {
    const tone = folderInk(theme, family);
    assert.equal(folderNodeInk(theme, family, 'file', 'other', muted), muted ? tone.mutedFile : tone.file);
    for (const status of statuses) {
      assert.equal(folderNodeInk(theme, family, 'directory', status, muted), muted ? tone.mutedFolder : tone.folder);
      assert.equal(folderNodeInk(theme, family, 'file', status, muted), (muted ? spatialInk[theme].muted : spatialInk[theme])[status]);
    }
  }
});

test('dark folder landmarks lead their files; both stay visible without a glow or outline', () => {
  const background = spatialInk.dark.background;
  for (let family = -1; family < 6; family++) {
    const tone = folderInk('dark', family);
    assert.ok(lightness(tone.folder) > lightness(tone.file));
    assert.ok(lightness(tone.file) > lightness(tone.mutedFile));
    assert.ok(contrast(tone.file, background) >= 4.5);
  }
});

test('actual Spatial and Folder Atlas graphs share families, paths and status colors from PR to repository view', () => {
  const files = ['README.md', 'src/lib/read.ts', 'src/main.ts', 'src/read.test.ts', 'docs/guide.md', 'tests/check.ts'];
  const workspace = workspaceGraphLayouts({ files: [{ path: files[1], status: 'M' }], impacted: [files[5]], repositoryFiles: files });
  const repo = workspaceGraphLayouts({ files: [], repositoryFiles: [...files].reverse() })('refined');
  const mark = (g: Graph3d) => {
    const byName = assignFolderFamilies(g.clusters.map(c => c.name));
    return new Map(g.nodes.map(n => {
      const family = byName.get(g.clusters[n.cluster].name)!;
      return [n.path, { family, fill: folderNodeInk('light', family, n.kind, n.status, false) }];
    }));
  };
  const spatial = mark(workspace('refined')), atlas = mark(workspace('folders')), clean = mark(repo);
  assert.deepEqual(atlas, spatial);
  for (const [path, { family }] of spatial) assert.equal(family, clean.get(path)?.family);
  assert.equal(spatial.get('README.md')?.family, -1);
  assert.equal(spatial.get('src')?.family, spatial.get('src/main.ts')?.family);
  assert.equal(spatial.get('src/lib')?.family, spatial.get('src/lib/read.ts')?.family);
  assert.notEqual(spatial.get('tests')?.family, spatial.get('src')?.family);
  assert.equal(spatial.get(files[1])?.fill, spatialInk.light.changed);
  assert.equal(spatial.get(files[5])?.fill, spatialInk.light.impacted);
});
