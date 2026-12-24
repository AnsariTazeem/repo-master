import test from 'node:test';
import assert from 'node:assert/strict';
import type { Graph3dCluster, Vec3 } from '../src/client/graph-3d.ts';
import { fitMapPlane } from '../src/client/map-plane-fit.ts';

const folder: Graph3dCluster = { name: 'src', label: 'src', color: '#abc', labelColor: '#abc', center: [0,0,0],
  ring: { center: [0,0,0], radius: 80 }, bounds: { left: -45, right: 43, bottom: -34, top: 32 } };

test('overview contains every Atlas corner below chrome on portrait and split laptop canvases', () => {
  const files: Vec3[] = [[29,20,0],[32,21,0]]; // PR changes concentrated in one corner
  for (const [width,height] of [[367,355],[302,438],[720,266],[1160,630]]) {
    const {center,distance} = fitMapPlane(files,[folder],width,height,50);
    const unitsPerPixel = 2 * distance * Math.tan(25 * Math.PI / 180) / height;
    for (const x of [-45,43]) for (const y of [-34,32]) {
      const sx = width/2+(x-center[0])/unitsPerPixel, sy=height/2-(y-center[1])/unitsPerPixel;
      assert(sx>=Math.min(24,width*.075) && sx <= width-Math.min(24,width*.075));
      assert(sy>=Math.min(60,height*.24) && sy <= height-Math.min(24,height*.1));
    }
    assert(fitMapPlane(files,[],width,height,50).distance < distance);
  }
});

test('Spatial uses the drawn cluster ring but not the undrawn root bucket; frames are deterministic', () => {
  const ring = { ...folder, bounds: undefined, ring: {center:[20,-10,0] as Vec3, radius:30} };
  const points:Vec3[]=[[23,-8,0],[-31,10,0]];
  const base=fitMapPlane(points,[ring],400,285,50);
  assert.deepEqual(base,fitMapPlane([...points].reverse(),[ring],400,285,50));
  assert.deepEqual(base,fitMapPlane(points,[ring,{...ring,name:'',ring:{center:[300,300,0],radius:200}}],400,285,50));
  assert(base.distance>fitMapPlane(points,[],400,285,50).distance);
  assert.equal(base.center[2],0);
});

test('empty, degenerate, and very small viewports have finite results',()=>{
  for(const value of [fitMapPlane([],[],390,355,50),fitMapPlane([[NaN,1,0]],[],0,0,NaN),
    fitMapPlane([[2,1,0]],[],1,1,50)]) {
    assert(value.distance > 0 && Number.isFinite(value.distance));
    assert(value.center.every(Number.isFinite));
  }
});

test('narrow overview leaves the lower-right touch control clear of the last Atlas row', () => {
  const width=367, height=355, fov=50;
  const region = {...folder, bounds:{left:-27,right:27,bottom:-20,top:20}};
  const {center,distance}=fitMapPlane([], [region], width,height,fov);
  const step=2*distance*Math.tan(fov*Math.PI/360)/height;
  const bottomPixel=height/2-(region.bounds.bottom-center[1])/step;
  assert.ok(bottomPixel <= height-60, `Atlas reaches coverage control: ${bottomPixel}`);
  assert.ok(height/2-(region.bounds.top-center[1])/step>=60);
});

test('a portrait Spatial refit keeps the top folder caption below the toolbar', () => {
  const width=367,height=355,fov=50;
  const ring={...folder,bounds:undefined,ring:{center:[8,0,0] as Vec3,radius:20}};
  const {center,distance}=fitMapPlane([], [ring], width,height,fov);
  const step=2*distance*Math.tan(fov*Math.PI/360)/height;
  const captionCenter=height/2-(ring.ring.radius+1.5-center[1])/step;
  assert.ok(captionCenter-8>=56, `Folder title under controls: ${captionCenter}`);
});
