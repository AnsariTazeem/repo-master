import test from 'node:test';
import assert from 'node:assert/strict';
import {PerspectiveCamera, Vector3} from 'three';
import type {Graph3dNode, Vec3} from '../src/client/graph-3d.ts';
import {placeRefinedLabel, refinedLandmarks, refinedFrame} from '../src/client/map-refined-frame.ts';

const cloud:Vec3[]=[[-21,-10,-7],[29,-13,4],[6,11,-25],[11,2,26],[-16,8,5]];
for(const [aspect,ray] of [[2.4,[.35,.25,.9]],[.62,[-.4,.7,-.2]],[1,[0,1,0]]] as const) {
  test('frame keeps original points inside frustum for aspect '+aspect,()=>{
    const {center,distance}=refinedFrame(cloud,ray,50,aspect),cam=new PerspectiveCamera(50,aspect,.1,1000);
    cam.position.fromArray(center).addScaledVector(new Vector3(...ray).normalize(),distance);
    cam.lookAt(...center);cam.updateMatrixWorld();
    for(const point of cloud){
      const projected=new Vector3(...point).project(cam);
      assert.ok(Math.abs(projected.x)<.96&&Math.abs(projected.y)<.92&&projected.z>-1&&projected.z<1,JSON.stringify(projected));
    }
    assert.deepEqual(refinedFrame([...cloud].reverse(),ray,50,aspect),{center,distance});
  });
}
test('empty, coincident, and invalid input remain finite',()=>{
  assert.deepEqual(refinedFrame([], [NaN,0,0], NaN, 0),{center:[0,0,0],distance:14});
  const single=refinedFrame([[5,5,5],[Infinity,NaN,0]],[0,0,0],0,0);
  assert.ok(single.center.every(Number.isFinite));
  assert.equal(single.distance,14);
});
test('wide horizontal groups use the available horizontal field of view',()=>{
  const wide:Vec3[]=[[-35,1,-2],[35,1,0],[0,-2,-5]];
  assert.ok(refinedFrame(wide,[0,0,1],50,2.4).distance<refinedFrame(wide,[0,0,1],50,1).distance*.5);
});
const node=(id:string,kind:Graph3dNode['kind'],cluster:number):Graph3dNode=>({id,path:id,label:id,kind,cluster,status:'other',position:[0,0,0],flat:[0,0,0],size:1});
const nodes=[node('docs','directory',0),node('docs/q','file',0),node('lib','directory',1),node('lib/sub','directory',1),node('lib/p','file',1),node('lib/r','file',1),node('top.ts','file',2)];
test('real visible directory landmarks are stable and never invent the root',()=>{
  assert.deepEqual(refinedLandmarks(nodes,undefined,true,true).map(m=>m.node.id),['lib','docs']);
  assert.deepEqual(refinedLandmarks(nodes.filter(n=>n.id!=='lib'),undefined,false,true).map(m=>m.node.id),['docs']);
});
test('folder landmarks reserve the same slots before optional selection, independent of cursor proximity',()=>{
  const expected=[['lib','folder'],['docs','folder']];
  for(const selected of [undefined,'docs/q','lib/r','docs']){
    const names=refinedLandmarks(nodes,selected,true,true);
    assert.deepEqual(names.filter(m=>m.role==='folder').map(m=>[m.node.id,m.role]),expected);
    assert.equal(names.filter(m=>m.node.id===selected).length,selected?1:0);
    assert.deepEqual(refinedLandmarks([...nodes].reverse(),selected,true,true),names);
  }
  assert.deepEqual(refinedLandmarks(nodes,'docs/q',true,false).map(m=>m.node.id),['docs/q']);
  assert.deepEqual(refinedLandmarks(nodes,'docs/q',false,false),[]);
});
test('a close cluster of visible folder names has more than four collision-free anchor positions',()=>{
  const vp={width:320,height:180}, occupied:Array<{left:number;top:number;right:number;bottom:number}>=[];
  for(let i=0;i<5;i++){
    const mark=placeRefinedLabel(150+i,90,35,15,vp,occupied,0,4,true);
    assert.ok(mark,'missing landmark '+i);
    occupied.push(mark.rect);
  }
});
test('labels avoid controls, edges and prior higher-priority names; keep their last side when free',()=>{
  const vp={width:240,height:140}, a=placeRefinedLabel(120,70,44,15,vp,[]);assert.ok(a);
  const b=placeRefinedLabel(120,70,44,15,vp,[a.rect]);assert.ok(b);assert.notEqual(a.slot,b.slot);
  assert.equal(placeRefinedLabel(120,70,44,15,vp,[],b.slot)?.slot,b.slot);
  assert.equal(placeRefinedLabel(120,70,44,15,vp,[{left:0,top:0,right:240,bottom:140}]),undefined);
  assert.equal(placeRefinedLabel(-10,70,44,15,vp,[]),undefined);
  assert.equal(placeRefinedLabel(120,70,500,15,vp,[]),undefined);
});

import { chooseRefinedOverviewRay, refinedFocusDistance } from '../src/client/map-refined-frame.ts';

test('upright automatic overview only runs for wide, well-populated scenes; no reverse view',()=>{
  const ray:Vec3=[.35,.25,.9], simulated:Vec3[]=Array.from({length:160},(_,i)=>[Math.sin(i*3.3)*12,Math.floor(i/10)*3+Math.cos(i)*5,Math.cos(i*.45)*22]);
  assert.equal(chooseRefinedOverviewRay(simulated,ray,50,.58),ray);
  assert.equal(chooseRefinedOverviewRay(simulated.slice(0,7),ray,50,2),ray);
  const a=chooseRefinedOverviewRay(simulated,ray,50,2.4),b=chooseRefinedOverviewRay(simulated,ray,50,2.4);
  assert.deepEqual(a,b);
  assert.ok(new Vector3(...a).angleTo(new Vector3(...ray))<Math.PI/3);
  const {center,distance}=refinedFrame(simulated,a,50,2.4),cam=new PerspectiveCamera(50,2.4,.1,1000);
  cam.position.fromArray(center).addScaledVector(new Vector3(...a).normalize(),distance);cam.lookAt(...center);cam.updateMatrixWorld();
  for(const p of simulated){const q=new Vector3(...p).project(cam); assert.ok(Math.abs(q.x)<1 && Math.abs(q.y)<1 && q.z>-1 && q.z<1);}
});
test('selected neighbourhood limits runaway zoom without clipping wide neighbourhoods',()=>{
  assert.ok(refinedFocusDistance(15,120)>=48);
  assert.equal(refinedFocusDistance(80,120),80);
  assert.equal(refinedFocusDistance(20,24),20);
});
test('picked label clears entire projected ring, including large foreground glyphs',()=>{
  for(const desired of [0,1,2,3]){
    const r=42,v={width:600,height:400};
    const label=placeRefinedLabel(300,200,83,17,v,[],desired,r);
    assert.ok(label); const {left,right,top,bottom}=label.rect;
    assert.ok(left>=300+r+3||right<=300-r-3||top>=200+r+3||bottom<=200-r-3);
  }
});
