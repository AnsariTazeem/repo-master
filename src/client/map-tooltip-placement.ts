import { labelPlacement } from './node-pick.ts';
import type { ScreenRect } from './map-refined-frame.ts';

type Size = {width: number; height: number};
type Anchor = {x: number; y: number; radius: number};

/** Landmarks own their positions: move the transient tooltip, not the labels.
 * Prefer the familiar side unless the card would cover text or controls.
 * On extremely small canvases choose the least obstructive position. */
export function placeMapTooltip(node: Anchor, card: Size, area: Size, obstacles: readonly ScreenRect[]) {
  const gap = 12, initial = labelPlacement(node, card, area, gap);
  if (!obstacles.length) return initial;
  const score = (x: number, y: number) => {
    let blocked = 0;
    for (const r of obstacles) {
      const w = Math.max(0, Math.min(x + card.width, r.right + 2) - Math.max(x, r.left - 2));
      const h = Math.max(0, Math.min(y + card.height, r.bottom + 2) - Math.max(y, r.top - 2));
      blocked += w * h;
    }
    return blocked;
  };
  let best = initial, penalty = score(initial.left, initial.top);
  if (!penalty) return best;
  const clamp = (v: number, edge: number) => Math.max(4, Math.min(v, edge - 4));
  const d = node.radius + gap, cx = node.x - card.width / 2, cy = node.y - card.height / 2;
  const left = node.x - d - card.width, right = node.x + d, top = node.y - d - card.height, bottom = node.y + d;
  for (const [x,y] of [[left,cy],[right,cy],[cx,top],[cx,bottom],[right,top],[left,top],[right,bottom],[left,bottom]]) {
    const l = clamp(x, area.width - card.width), t = clamp(y, area.height - card.height);
    const p = score(l,t);
    if (p >= penalty) continue;
    const x2 = Math.max(l, Math.min(node.x, l + card.width)), y2 = Math.max(t, Math.min(node.y, t + card.height));
    const dx = x2 - node.x, dy = y2 - node.y, length = Math.hypot(dx,dy);
    const k = length ? Math.min(node.radius, Math.max(0,length - 1)) / length : 0;
    best = {left:l,top:t,line:{x1:node.x+dx*k,y1:node.y+dy*k,x2,y2}};
    penalty=p;
    if (!penalty) break;
  }
  return best;
}
