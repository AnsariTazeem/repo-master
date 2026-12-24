import { equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { BufferGeometry, InstancedMesh, Matrix4, MeshBasicMaterial, OctahedronGeometry, PerspectiveCamera, Sphere, SphereGeometry, Vector3 } from 'three';
import { graph3dLimits } from '../src/client/graph-3d.ts';
import { captionContains, RenderedMarkerPicker } from '../src/client/map-marker-pick.ts';

const box={width:400,height:300};
const camera=new PerspectiveCamera(90,box.width/box.height,.1,60);
camera.position.z=20;camera.updateMatrixWorld();
function batch(geometry:BufferGeometry, poses:number[][],nodes:number[]) {
  const mesh=new InstancedMesh(geometry,new MeshBasicMaterial(),nodes.length);
  poses.forEach(([x,y,z,s],n)=>mesh.setMatrixAt(n,new Matrix4().makeScale(s,s,s).setPosition(x,y,z)));
  mesh.updateMatrixWorld(); return {mesh,nodes};
}
function screen(x:number,y:number,z:number) {
  const p=new Vector3(x,y,z).project(camera);return {x:(p.x+1)*box.width/2,y:(1-p.y)*box.height/2,box};
}
const sphere=()=>new SphereGeometry(1,14,10), diamond=()=>new OctahedronGeometry(1,0);
const both=(...values:number[])=> (i:number)=>values.includes(i);

test('exact hits do not acquire files in near-empty pixels, even inside the old nine-pixel radius',()=>{
  const picker=new RenderedMarkerPicker(), data=[batch(sphere(),[[0,0,0,.35]],[42])];
  const at=screen(0,0,0), pick=(dx:number,dy:number)=>picker.at({...at,x:at.x+dx,y:at.y+dy},camera,data,both(42));
  equal(pick(0,0),42);equal(pick(2,0),42);
  for(const [dx,dy] of [[3.5,0],[-4,0],[0,4],[2.5,2.5],[8,0],[0,-8]]) equal(pick(dx,dy),undefined);
});
test('the empty corner of a folder diamond is not a painted marker, unlike its face',()=>{
  const picker=new RenderedMarkerPicker(), data=[batch(diamond(),[[0,0,0,1]],[13])];
  equal(picker.at(screen(.3,.3,0),camera,data,both(13)),13);
  equal(picker.at(screen(.63,.63,0),camera,data,both(13)),undefined);
});
test('frontmost eligible triangle wins even when two projected centers coincide',()=>{
  const picker=new RenderedMarkerPicker(), files=batch(sphere(),[[0,0,1,.5],[0,0,-3,1]], [17,3]);
  const folders=batch(diamond(),[[0,0,3,.5]],[28]);
  for (const ordered of [[files,folders],[folders,files]]) {
    equal(picker.at(screen(0,0,0),camera,ordered,both(3,17,28)),28);
    equal(picker.at(screen(0,0,0),camera,ordered,both(3,17)),17);
    equal(picker.at(screen(0,0,0),camera,ordered,both()),undefined);
  }
});
test('hits use the latest instance pose and a clipped marker cannot acquire a pointer',()=>{
  const picker=new RenderedMarkerPicker(), f=batch(sphere(),[[0,0,0,.4],[0,20,-50,.4]],[9,4]);
  // Like the canvas, keep the aggregate bound fixed over every bounded
  // layout. The outermost marker may leave its previous per-pose bounds.
  f.mesh.boundingSphere=new Sphere(new Vector3(),graph3dLimits.flatRadius*1.5);
  const at=screen(0,0,0);equal(picker.at(at,camera,[f],both(9,4)),9);
  f.mesh.setMatrixAt(0,new Matrix4().makeScale(.4,.4,.4).setPosition(2,0,0));
  equal(picker.at(at,camera,[f],both(9,4)),undefined);
  equal(picker.at(screen(2,0,0),camera,[f],both(9,4)),9);
  equal(picker.at(screen(0,20,-50),camera,[f],both(9,4)),undefined);
});
test('caption hits require both current element and text bounds; padding and clipped text are blank',()=>{
  const box={left:10,top:10,right:50,bottom:25}, text={left:13,top:12,right:75,bottom:23};
  ok(captionContains(18,15,box,text));equal(captionContains(11,15,box,text),false);
  equal(captionContains(35,24,box,text),false);equal(captionContains(65,15,box,text),false);
  equal(captionContains(50,15,box,text),false);
});
