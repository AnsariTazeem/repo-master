import assert from 'node:assert/strict';
import test from 'node:test';
import { MapHoverLinks } from '../src/client/map-hover-links.ts';
import { MapHoverMotion } from '../src/client/map-hover-motion.ts';

// Folder -> two siblings; file 1 -> 3 -> 4 are actual visible source links.
// Node 5 deliberately has no visible incident edge.
const edges = [{kind:'parent'},{kind:'parent'},{kind:'impact'},{kind:'impact'}] as const;
const indices = [[0,1],[0,2],[1,3],[3,4]] as const;
const inks = {parent:[0.30,0.47,0.75], impact:[0.90,0.58,0.13]};
function scene() {
  const links = new MapHoverLinks(edges, indices), motion = new MapHoverMotion();
  const colors = Float32Array.from({length:24}, (_,i) => 0.07 * (1 + i % 3));
  links.setBase(colors);
  const base = colors.slice();
  return {links,motion,colors,base,hover:(node:number|undefined,now=0,reduced=true,enabled=true)=>{
    motion.update(node, now, reduced);
    return links.update(colors, motion, enabled, inks);
  }};
}
function edge(colors:Float32Array,i:number) { return colors.slice(i*6,i*6+6); }

test('hover distinguishes actual folder containment from an incident reference, not siblings or a second hop', () => {
  const s = scene();
  assert.ok(s.hover(1));
  assert.notDeepEqual(edge(s.colors,0),edge(s.base,0));
  assert.deepEqual(edge(s.colors,1),edge(s.base,1)); // sibling is not adjacent
  assert.notDeepEqual(edge(s.colors,2),edge(s.base,2));
  assert.deepEqual(edge(s.colors,3),edge(s.base,3)); // no invented second hop
  assert.ok(s.colors[2] > s.colors[0]); // cool scaffold
  assert.ok(s.colors[12] > s.colors[14]); // warm source link
  for (const i of [0,1,3]) assert.equal(s.links.contextFade(i),0);
  for (const i of [2,4]) assert.equal(s.links.contextFade(i),1);
});

test('hidden edges, leave, and hovering an isolated node restore the exact base without visual inference', () => {
  const s = scene();
  s.hover(1);
  s.hover(1,1,true,false);
  assert.deepEqual(s.colors,s.base);
  assert.equal(s.links.contextFade(2),0);
  assert.ok(s.hover(1,2,true,true));
  s.hover(5,3);
  assert.deepEqual(s.colors,s.base);
  assert.equal(s.links.contextFade(3),0);
  s.hover(0,4);
  s.hover(undefined,5);
  assert.deepEqual(s.colors,s.base);
});

test('rapid sweeps share finite glyph motion and do not keep updating the edge buffer after settling', () => {
  const s = scene();
  s.hover(1,0,false);
  s.hover(1,60,false);
  const mid = s.colors.slice();
  s.hover(1,120,false);
  assert.notDeepEqual(s.colors,mid);
  assert.equal(s.hover(1,1000,false),false);
  s.hover(2,1001,false);
  s.hover(2,1040,false);
  assert.notDeepEqual(edge(s.colors,0),edge(s.base,0));
  assert.notDeepEqual(edge(s.colors,1),edge(s.base,1));
  s.hover(2,1200,false);
  assert.deepEqual(edge(s.colors,0),edge(s.base,0)); // outgoing mark gone
  s.hover(undefined,1201,false);
  s.hover(undefined,1310,false);
  assert.deepEqual(s.colors,s.base);
  assert.equal(s.hover(undefined,1600,false),false);
});

test('a persistent selection or theme repaint becomes the exact restore target even mid-hover', () => {
  const s = scene();
  s.hover(1);
  const newBase = Float32Array.from(s.base, n => n + .2);
  s.colors.set(newBase);
  s.links.setBase(s.colors);
  s.hover(1,20);
  assert.notDeepEqual(s.colors,newBase);
  s.hover(undefined,40);
  assert.deepEqual(s.colors,newBase);
});

test('missing ends or a self-edge cannot dim the rest of the map', () => {
  const links = new MapHoverLinks([{kind:'parent'},{kind:'impact'}], [[0,-1],[0,0]]);
  const colors = new Float32Array(12).fill(.2);
  const motion = new MapHoverMotion();
  links.setBase(colors);
  motion.update(0,0,true);
  assert.equal(links.update(colors,motion,true,inks),false);
  assert.equal(links.contextFade(1),0);
});
