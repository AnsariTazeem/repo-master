import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildGraph3d, cameraFov, frameDistance } from '../src/client/graph-3d.ts';
import { fallbackLabelOverview } from '../src/client/map-label-scale.ts';
import { fitMapPlane } from '../src/client/map-plane-fit.ts';

test('a deep link uses the active layout and projection, even without a previous overview frame', () => {
  const paths = Array.from({length: 30}, (_,i) => 'src/part' + i + '.ts');
  const graph = buildGraph3d({ layout:'folders', files:[{status:'M',path:'src/part3.ts'}], repositoryFiles:paths });
  const before = JSON.stringify(graph);
  const flat = fallbackLabelOverview(graph,'2d',480,310);
  assert.equal(flat, Math.min(395, fitMapPlane(graph.nodes.map(n => n.flat),graph.clusters,480,310,cameraFov).distance));
  const changed = graph.nodes.filter(n => n.kind === 'file' && n.status !== 'other');
  const orbit = fallbackLabelOverview(graph,'3d',480,310);
  assert.equal(orbit,frameDistance(changed.map(n=>n.position)).distance);
  assert.notEqual(flat,orbit);
  assert.equal(JSON.stringify(graph),before);
});

test('reference scales remain finite on empty and narrow maps', () => {
  for(const layout of ['refined','folders'] as const) {
    const graph=buildGraph3d({layout,files:[]});
    for(const mode of ['3d','2d'] as const) for(const size of [0,100,1366]) {
      const distance=fallbackLabelOverview(graph,mode,size,320);
      assert.ok(Number.isFinite(distance) && distance>0 && distance<=395);
    }
  }
});
