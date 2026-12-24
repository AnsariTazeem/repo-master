import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { buildGraph3d, workspaceGraphLayouts, type Graph3d } from '../src/client/graph-3d.ts';
import { requestedMapLayout, mapLayoutPreference, workspaceMapLayouts } from '../src/client/map-layouts.ts';
const files = [{ path:'src/ui/Button.tsx', status:'M' as const },{path:'test/bounds.ts',status:'A' as const}];
const repositoryFiles = [...files.map(f=>f.path),'src/ui/Menu.tsx','src/core/Store.ts','README.md'];
const impacted=['src/core/Store.ts'];
const impactEdges=[{from:'src/ui/Button.tsx',to:'src/core/Store.ts'}];
test('both workspace layouts use exactly the same inventory, coverage and canonical evidence endpoints',()=>{
  const data=(graph:Graph3d)=>({ nodes:graph.nodes.map(n=>[n.id,n.status]), edges:graph.edges, coverage:graph.coverage });
  const source=buildGraph3d({files, repositoryFiles,impacted,impactEdges,layout:'folders'});
  for (const layout of ['refined','folders'] as const) {
    const g=buildGraph3d({files, repositoryFiles,impacted,impactEdges,layout});
    assert.deepEqual(data(g),data(source));
    assert.ok(g.nodes.every(n=>[...n.flat,...n.position].every(Number.isFinite)));
  }
});
test('the workspace has two layouts; legacy link aliases never expose extra modes',()=>{
  assert.deepEqual(workspaceMapLayouts.map(x=>x.label),['Spatial','Folder Atlas']);
  for (const old of ['refined','spatial','contours','branches','reference'])
    assert.equal(requestedMapLayout('?file=map.ts&map='+old),'refined');
  for (const atlas of ['atlas','folders']) assert.equal(requestedMapLayout('?map='+atlas),'folders');
  assert.equal(requestedMapLayout('?map=missing'),undefined);
  assert.equal(requestedMapLayout(''),undefined);
});

test('switching views reuses visited coordinates, inventory coverage and evidence without contaminating the next PR',()=>{
  const args={files,repositoryFiles,impacted,impactEdges};
  const view=workspaceGraphLayouts(args);
  const atlas=view('folders');
  const original=structuredClone(atlas);
  assert.deepEqual(buildGraph3d(args),view('refined'));
  const spatial=view('refined');
  assert.deepEqual(spatial,buildGraph3d({...args,layout:'refined'}));
  assert.deepEqual(atlas,buildGraph3d({...args,layout:'folders'}));
  assert.deepEqual(atlas,original);
  assert.strictEqual(spatial.edges,atlas.edges);
  assert.strictEqual(spatial.coverage,atlas.coverage);
  assert.strictEqual(view('refined'),spatial);
  assert.strictEqual(view('folders'),atlas);
  assert.notDeepEqual(spatial.nodes.map(n=>n.position),atlas.nodes.map(n=>n.position));
  const next=workspaceGraphLayouts({files:[{path:'new.py',status:'A'}]});
  assert.deepEqual(next('refined').nodes.map(n=>n.path),['new.py']);
});

test('layout survives PR changes and reload in this tab; an explicit link wins',()=>{
  const values=new Map<string,string>();
  const store={getItem:(k:string)=>values.get(k)??null,setItem:(k:string,v:string)=>{values.set(k,v)}};
  const key='repo-master:map-comparison-layout';
  for (const alias of ['branches','contours','reference','spatial']) {
    values.set(key,alias);
    assert.equal(mapLayoutPreference('',store).get(),'refined');
  }
  values.set(key,'atlas');
  assert.equal(mapLayoutPreference('',store).get(),'folders');
  assert.equal(mapLayoutPreference('?map=unknown',store).get(),'folders');
  assert.equal(mapLayoutPreference('?map=branches',store).get(),'refined');
  assert.equal(values.get(key),'refined');
  const first=mapLayoutPreference('?map=folders',store);
  assert.equal(first.get(),'folders');
  first.select('refined');
  assert.equal(mapLayoutPreference('',store).get(),'refined');
  assert.equal(mapLayoutPreference('?map=atlas',store).get(),'folders');
  const denied=mapLayoutPreference('?map=refined',{ getItem(){throw Error('blocked')}, setItem(){throw Error('blocked')} });
  denied.select('folders');
  assert.equal(denied.get(),'folders');
});
