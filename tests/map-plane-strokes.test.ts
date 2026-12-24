import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BufferAttribute, BufferGeometry, Float32BufferAttribute,
  type InstancedBufferAttribute, type InterleavedBufferAttribute,
} from 'three';
import type { Graph3dEdge } from '../src/client/graph-3d.ts';
import { createPlaneStrokes, planeStrokeWidth } from '../src/client/map-plane-strokes.ts';

function fixture() {
  const source = new BufferGeometry();
  source.setAttribute('position', new Float32BufferAttribute([1,2,0, 3,4,0, 3,4,0, 5,6,0], 3));
  source.setAttribute('color', new Float32BufferAttribute([1,0,0, 0,1,0, 0,1,0, 0,0,1], 3));
  const edges: Graph3dEdge[] = [
    { from:'src', to:'src/a', kind:'parent' },
    { from:'src/a', to:'src/b', kind:'impact' },
  ];
  const packet = createPlaneStrokes(source, edges, [[0,1],[1,2]]);
  const g = packet.mesh.geometry;
  return { source, packet, g, interleaved: (key: string) => g.getAttribute(key) as InterleavedBufferAttribute };
}

test('one batched 2D stroke per supplied typed edge, using its exact endpoints and inks', () => {
  const { source, packet, g, interleaved } = fixture();
  const get = (key: string, i: number) => { const a = interleaved(key); return [a.getX(i),a.getY(i),a.getZ(i)]; };
  assert.equal(g.instanceCount, 2);
  assert.equal(g.index?.count, 6);
  assert.deepEqual(get('startPoint', 0), [1,2,0]);
  assert.deepEqual(get('endPoint', 1), [5,6,0]);
  assert.deepEqual(get('startInk', 1), [0,1,0]);
  assert.deepEqual(get('endInk', 1), [0,0,1]);
  assert.equal(interleaved('startPoint').array, source.getAttribute('position').array);
  assert.equal(interleaved('endInk').array, source.getAttribute('color').array);
  const widths = g.getAttribute('strokeWidth');
  assert.ok(Math.abs(widths.getX(0) - planeStrokeWidth.parent) < 1e-5);
  assert.ok(Math.abs(widths.getX(1) - planeStrokeWidth.impact) < 1e-5);
  assert.ok(widths.getX(1) > 2 * widths.getX(0));
  packet.dispose(); source.dispose();
});

test('only changed buffers upload; viewport resize, pan, and settled frames need no per-edge rewrites', () => {
  const { source, packet, g, interleaved } = fixture();
  const scales = Float32Array.from([1,2,3]);
  const pos = interleaved('startPoint').data, ink = interleaved('startInk').data;
  const radii = g.getAttribute('nodeRadii') as InstancedBufferAttribute;
  const versions = () => [pos.version, ink.version, radii.version];
  packet.sync(774,388,scales,true);
  assert.deepEqual([...radii.array], [1,2,2,3]);
  const [pv,cv,rv] = versions();
  packet.sync(302,390,scales,false);
  assert.deepEqual(packet.mesh.material.uniforms.viewport.value.toArray(), [302,390]);
  assert.deepEqual(versions(), [pv,cv,rv]);
  const sourceInk = source.getAttribute('color') as BufferAttribute;
  sourceInk.setXYZ(0,0,0,0.75); sourceInk.needsUpdate = true;
  packet.sync(302,390,scales,false);
  assert.equal(interleaved('startInk').getZ(0), .75);
  assert.deepEqual(versions(), [pv,cv+1,rv]);
  const sourcePosition = source.getAttribute('position') as BufferAttribute;
  sourcePosition.setXYZ(2,3,4.5,0); sourcePosition.needsUpdate = true;
  scales[1] = 1.5;
  packet.sync(302,390,scales,true);
  assert.deepEqual([...radii.array], [1,1.5,1.5,3]);
  assert.deepEqual(versions(), [pv+1,cv+1,rv+1]);
  packet.sync(302,390,scales,true);
  assert.deepEqual(versions(), [pv+1,cv+1,rv+1]);
  packet.dispose(); source.dispose();
});
