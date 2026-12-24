import test from 'node:test';
import assert from 'node:assert/strict';
import type { Graph3dNode } from '../src/client/graph-3d.ts';
import { detailBudget, detailCandidates, labelLevel, placeDetailLabels } from '../src/client/map-adaptive-labels.ts';

const node=(id:string, kind:Graph3dNode['kind']='file', status:Graph3dNode['status']='other',cluster=1):Graph3dNode =>
  ({id:kind+':'+id,path:id,label:id.split('/').pop()!,kind,status,cluster,position:[0,0,0],flat:[0,0,0],size:1});
const visible=[node('src/a','file','changed'),node('docs','directory','other',2),node('src/z')];
const screen={width:640,height:320}, box={width:60,height:15};
test('overview is quiet; zoom levels have hysteresis and return to baseline',()=>{
  let level=labelLevel(1,0); assert.equal(level,0);
  level=labelLevel(1.51,level); assert.equal(level,1);
  level=labelLevel(1.38,level); assert.equal(level,1);
  level=labelLevel(2.3,level); assert.equal(level,2);
  level=labelLevel(2.06,level); assert.equal(level,2);
  level=labelLevel(1.95,level); assert.equal(level,1);
  assert.equal(labelLevel(1.26,level),0);
  for(const bad of [NaN,Infinity,-1,0]) assert.equal(labelLevel(bad,2),0);
});
test('detail budget scales with the canvas, not the repository size',()=>{
  assert.equal(detailBudget(1200,700,0),0);
  assert.equal(detailBudget(119,700,2),0);
  assert.ok(detailBudget(390,215,1)<detailBudget(1000,680,1));
  assert.ok(detailBudget(390,215,2)>detailBudget(390,215,1));
  assert.ok(detailBudget(5000,5000,2)<=12);
});
test('stable nearby evidence, directories and context candidates, never invented or relabelled',()=>{
  const extra=node('src/b','file','changed');
  const updated=[...visible,extra,node('docs/r','file','changed',2),node('','directory')];
  const ordered=detailCandidates(updated);
  assert.deepEqual(ordered.map(n=>n.path),['docs/r','docs','src/z','src/a','src/b']);
  assert.deepEqual(ordered,detailCandidates([...updated].reverse()));
  assert.equal(ordered.find(n=>n.id===extra.id),extra);
  assert.deepEqual(updated.map(x=>x.label),['a','docs','z','b','r','']);
});
test('PR detail captions place edits and possible dependents ahead of context, fairly across folders',()=>{
  const nodes=[
    node('docs/a.md','file','other',1),node('docs/lib','directory','other',1),
    node('src/a','file','changed',2),node('src/b','file','added',2),
    node('src/c','file','impacted',2),node('tests/a','file','deleted',3),node('tests/b','file','impacted',3),
  ];
  const ranked=detailCandidates(nodes,true);
  assert.deepEqual(ranked.map(n=>n.path),['src/a','src/c','tests/a','tests/b','src/b','docs/lib','docs/a.md']);
  assert.deepEqual(ranked,detailCandidates([...nodes].reverse(),true));
  assert.equal(ranked[0],nodes[2]);
  assert.equal(ranked[1].status,'impacted');
  assert.deepEqual(detailCandidates(nodes,false).slice(0,3).map(n=>n.path),['src/a','docs/lib','docs/a.md']);
});
test('unplaceable PR captions never reserve a slot or hide placeable ordinary context',()=>{
  const offscreen=node('src/deleted','file','deleted');
  const selected=node('src/modified','file','changed');
  const other=node('docs/guide.md');
  const ranked=detailCandidates([other,selected,offscreen],true);
  const placed=placeDetailLabels(ranked,screen,1,[],new Set([selected.id]),true,
    n=>({x:n===offscreen ? -10 : 100,y:100,radius:4}),()=>box,()=>undefined);
  assert.deepEqual(placed.map(p=>p.node),[other]);
});
test('placements use exact node ID, not basename; no hidden, duplicate or behind-camera marks',()=>{
  const n1=node('src/id.ts'),n2=node('lib/id.ts'),n3=node('out/id.ts');
  const list=[n1,n2,n3,...visible]; const points=new Map(list.map((n,i)=>[n.id,{x:12+i*100,y:60,radius:5}]));
  const result=placeDetailLabels(list,screen,8,[],new Set([n2.id]),false,
    n=>n===n3 ? undefined : points.get(n.id),()=>box,()=>undefined);
  assert.deepEqual(result.map(r=>r.node.path),['src/id.ts','src/a','src/z']);
  assert.equal(result[0].node,n1);
});
test('dense scene stays bounded; higher-priority landmarks, tooltip and toolbar block colliding labels',()=>{
  const dense=Array.from({length:200},(_,i)=>node('a/'+i));
  const busy=[{left:0,right:240,top:0,bottom:225}];
  const picks=placeDetailLabels(dense,screen,3,busy,new Set(),true,()=>({x:300,y:120,radius:8}),()=>box,()=>undefined);
  assert.ok(picks.length>0 && picks.length<=3);
  for(const {rect} of picks){
    assert.ok(rect.left>=244);
    for(const {rect:b} of picks) if(rect!==b) assert.ok(rect.right+4<=b.left || b.right+4<=rect.left || rect.bottom+4<=b.top || b.bottom+4<=rect.top);
  }
  assert.deepEqual(placeDetailLabels(dense,screen,12,[{left:0,right:640,top:0,bottom:320}],new Set(),true,()=>({x:300,y:120,radius:8}),()=>box,()=>undefined),[]);
  let projected=0;placeDetailLabels(dense,screen,0,[],new Set(),true,()=>{ projected++;return undefined;},()=>box,()=>undefined);assert.equal(projected,0);
});
