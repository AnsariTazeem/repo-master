import { test } from 'node:test';
import { deepStrictEqual, notDeepStrictEqual, ok } from 'node:assert/strict';
import { placeMapTooltip } from '../src/client/map-tooltip-placement.ts';
import { labelPlacement } from '../src/client/node-pick.ts';

const n = {x:140,y:105,radius:4}, card = {width:75,height:30}, area = {width:330,height:240};
test('ordinary tooltip placement is unchanged when it clears the landmarks', () => {
  deepStrictEqual(placeMapTooltip(n,card,area,[{left:8,top:8,right:24,bottom:28}]),labelPlacement(n,card,area,12));
});
test('the transient card moves away from a persistent name rather than hiding it', () => {
  const original=placeMapTooltip(n,card,area,[]), obstacle={left:original.left,top:original.top,right:original.left+35,bottom:original.top+16};
  const final=placeMapTooltip(n,card,area,[obstacle]);
  notDeepStrictEqual(final,original);
  ok(final.left+card.width < obstacle.left || final.left>obstacle.right || final.top+card.height < obstacle.top || final.top>obstacle.bottom);
  ok(final.line.x2>=final.left && final.line.x2<=final.left+card.width && final.line.y2>=final.top && final.line.y2<=final.top+card.height);
});
test('a cramped viewport still returns a finite, bounded tooltip position', () => {
  const v={width:130,height:72}, anchor={x:118,y:12,radius:3};
  const p=placeMapTooltip(anchor,card,v,[{left:0,top:0,right:v.width,bottom:v.height}]);
  ok(p.left>=0&&p.left+card.width<=v.width&&p.top>=0&&p.top+card.height<=v.height);
  ok(Object.values(p.line).every(Number.isFinite));
});
