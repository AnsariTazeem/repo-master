import { deepStrictEqual, equal, notDeepStrictEqual, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { buildGraph3d, type Graph3d } from '../src/client/graph-3d.ts';

import { placeAtlasFolderLabels } from '../src/client/map-folder-labels.ts';

const paths = ['src/api/read.ts','src/api/write.ts','src/db/cache.ts','src/index.ts','README.md','test/api/read.spec.ts','__proto__/constructor.ts'];
const input = { files: [{ path: paths[0], status: 'M' as const }], repositoryFiles: paths, impacted: [paths[3]], impactEdges: [{ from: paths[0], to: paths[3] }] };
const coords = (g:Graph3d) => g.nodes.map(n => [n.id, n.flat, n.position]);
const facts = (g:Graph3d) => ({ nodes:g.nodes.map(n => [n.id, n.status, n.kind]), edges:g.edges, omitted:g.omittedFiles });

test('choosing a folder layout changes position, not evidence, status or counts', () => {
  const original = buildGraph3d(input), atlas = buildGraph3d({...input, layout:'folders'});
  deepStrictEqual(facts(original), facts(atlas));
  notDeepStrictEqual(coords(original), coords(atlas));
  equal(atlas.layout, 'folders');
  for (const n of atlas.nodes) {
    const bounds = atlas.clusters[n.cluster].bounds!;
    const [x,y,z] = n.flat;
    equal(z, 0);
    ok(Number.isFinite(x) && x > bounds.left && x < bounds.right, n.path);
    ok(Number.isFinite(y) && y > bounds.bottom && y < bounds.top, n.path);
    equal(n.position[0], x);
    equal(n.position[2], -y);
    ok(Number.isFinite(n.position[1]));
  }
  const src = atlas.nodes.find(n => n.path === 'src')!, child = atlas.nodes.find(n => n.path === paths[0])!;
  ok(child.position[1] > src.position[1]);
});

test('atlas placement is invariant to input order, extra impact links or changes in file status for the same paths', () => {
  const a = buildGraph3d({files:[],repositoryFiles:paths,layout:'folders'});
  const b = buildGraph3d({...input,repositoryFiles:[...paths].reverse(),layout:'folders'});
  deepStrictEqual(coords(a),coords(b));
  deepStrictEqual(a.clusters,b.clusters);
});

test('each visible top-level folder occupies a separate nonempty rectangle', () => {
  const a = buildGraph3d({...input,layout:'folders'});
  const rects = a.clusters.filter(c=>c.bounds).map(c=>c.bounds!);
  for (let i=0;i<rects.length;i++) for (let j=i+1;j<rects.length;j++) {
    const l=rects[i],r=rects[j];
    ok(l.right <= r.left || r.right <= l.left || l.top <= r.bottom || r.top <= l.bottom);
  }
  equal(new Set(a.nodes.map(n=>n.flat.join(':'))).size, a.nodes.length);
});

test('an empty atlas and a deeply nested atlas have finite, separate positions within camera limits', () => {
  equal(buildGraph3d({ files:[], layout:'folders' }).nodes.length, 0);
  const deep = Array.from({length:110},(_,i)=>`d${i}`).join('/') + '/file';
  const atlas = buildGraph3d({ files:[], layout:'folders', repositoryFiles:[deep, ...Array.from({length:300},(_,i)=>`src/files/${i}.ts`)] });
  equal(atlas.nodes.filter(n=>n.kind==='file').length, 301);
  equal(new Set(atlas.nodes.map(n=>n.flat.join(':'))).size, atlas.nodes.length);
  for (const n of atlas.nodes) ok(Math.hypot(...n.position)<60);
});

test('Atlas labels move to a neighbouring slot instead of disappearing; preserve a valid slot during motion',()=>{
  const boxes=[
    {x:55,y:25,width:30,height:12}, {x:48,y:29,width:30,height:12},
    {x:10,y:10,width:45,height:10}, {x:91,y:25,width:30,height:12},
    {x:Number.NaN,y:25,width:10,height:12}, {x:-1,y:25,width:10,height:12},
  ];
  const labels=placeAtlasFolderLabels(boxes,160,100);
  deepStrictEqual(labels.map(Boolean),[true,true,true,true,false,false]);
  const moved=placeAtlasFolderLabels(boxes.map(b=>({...b,x:b.x+.2})),160,100,[],i=>labels[i]?.slot);
  deepStrictEqual(moved.map(r=>r?.slot),labels.map(r=>r?.slot));
  const bounds=labels.flatMap((r,i)=>!r?[]:[{left:boxes[i].x+r.dx-boxes[i].width/2,right:boxes[i].x+r.dx+boxes[i].width/2,
     top:boxes[i].y+r.dy-boxes[i].height/2,bottom:boxes[i].y+r.dy+boxes[i].height/2}]);
  for(const [i,r] of bounds.entries()) {
    ok(r.left>=0 && r.right<=160 && r.top>=0 && r.bottom<=100);
    for(const t of bounds.slice(0,i)) ok(r.left>=t.right || r.right<=t.left || r.top>=t.bottom || r.bottom<=t.top);
  }
});

test('Atlas captions can move clear of a toolbar but do not render through a fully occluded viewport',()=>{
  const names=[{x:64,y:36,width:48,height:16},{x:86,y:53,width:16,height:12}];
  const toolbar=[{left:30,right:69,top:20,bottom:45}];
  const placements=placeAtlasFolderLabels(names,400,220,toolbar);
  ok(placements.every(Boolean));
  for(const [i,r] of placements.entries()){
    const {x,y,width,height}=names[i];
    ok(r && (x+r.dx-width/2>=69 || x+r.dx+width/2<=30 || y+r.dy-height/2>=45 || y+r.dy+height/2<=20));
  }
  deepStrictEqual(placeAtlasFolderLabels(names,400,220,[{left:0,top:0,right:400,bottom:220}]),[undefined,undefined]);
  deepStrictEqual(toolbar,[{left:30,right:69,top:20,bottom:45}]);
});

test('a narrow Atlas caption can use an unobscured toolbar corner instead of blinking during a small pan',()=>{
  // Rendered 390px view; coordinates are in canvas space.
  const toolbar={left:125,right:358,top:7.5,bottom:53.5};
  const root={left:75,right:110.05,top:55.54,bottom:74.54};
  const publicLabel={left:110.9,right:148.2,top:68.68,bottom:87.68};
  const anchor={x:128.114,y:63.275,width:36,height:15};
  const [p]=placeAtlasFolderLabels([anchor],365.5,353.5,[toolbar,root,publicLabel],()=>1);
  ok(p);
  ok(p.slot>=9 && Math.abs(p.dx)<=42 && Math.abs(p.dy)<=23);
  const left=anchor.x+p.dx-21, top=anchor.y+p.dy-9.5, right=left+42, bottom=top+19;
  for(const obstacle of [toolbar,root,publicLabel])
    ok(left>=obstacle.right || right<=obstacle.left || top>=obstacle.bottom || bottom<=obstacle.top);
  const [moved]=placeAtlasFolderLabels([{...anchor,x:anchor.x+.2}],365.5,353.5,[toolbar,root,publicLabel],()=>p.slot);
  equal(moved?.slot,p.slot);
  ok(moved && Math.abs((anchor.x+.2+moved.dx)-(anchor.x+p.dx))<1);

  // Do not slide a clipped/offscreen anchor into view to create a fake name.
  deepStrictEqual(placeAtlasFolderLabels([{...anchor,x:-1}],365.5,353.5,[toolbar]),[undefined]);
});
