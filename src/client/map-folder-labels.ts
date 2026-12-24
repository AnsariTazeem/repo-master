import type { ScreenRect } from './map-refined-frame.ts';

export interface LabelBox { x: number; y: number; width: number; height: number }
export interface AtlasCaptionPosition { dx: number; dy: number; slot: number }

/** Keep Atlas names on their bands. Gentle orbit/pan may shift a caption away
 * from a neighbour, but cannot hide one merely because its centred slot was
 * occupied. Off-screen anchors are never pinned to the edge as false landmarks. */
export function placeAtlasFolderLabels(
  boxes: readonly LabelBox[], width: number, height: number,
  obstacles: readonly ScreenRect[] = [], previousSlot: (index: number) => number | undefined = () => undefined,
): (AtlasCaptionPosition | undefined)[] {
  const used: ScreenRect[] = [...obstacles];
  return boxes.map(({x,y,width:w,height:h},index) => {
    if (![x,y,w,h].every(Number.isFinite) || w <= 0 || h <= 0 || x<0 || y<0 || x>width || y>height) return;
    // Restrict alternatives to touching or immediately adjacent to the true
    // anchor; distant names could falsely suggest ownership by another folder.
    const xGap=w/2+4, yGap=h/2+4;
    const positions=[[0,0],[0,-h-5],[0,h+5],[xGap,0],[-xGap,0],[xGap,-yGap],[-xGap,-yGap],[xGap,yGap],[-xGap,yGap]];
    const prior=previousSlot(index)??0;
    const place = (slot:number) => {
      if(!positions[slot]) return;
      const [dx,dy]=positions[slot], left=x+dx-w/2-3, top=y+dy-h/2-2;
      const r={left,top,right:left+w+6,bottom:top+h+4};
      if(Math.abs(dx)>w+6 || Math.abs(dy)>h+8 || r.left<0 || r.top<0 ||
        r.right>width || r.bottom>height ||
        used.some(a=>r.left<a.right && r.right>a.left && r.top<a.bottom && r.bottom>a.top)) return;
      used.push(r);return {dx,dy,slot};
    };
    const basicCount=positions.length;
    const canSlide=!obstacles.some(r=>x>=r.left && x<=r.right && y>=r.top && y<=r.bottom);
    // A small space between two labels or a toolbar corner may miss every
    // regular offset. Try the nearby boundaries as extra local slots, never
    // across a region, through controls or pinned at the viewport edge.
    const slide=()=>{
      if(!canSlide || positions.length>basicCount) return;
      const xs=[0,xGap,-xGap], ys=[0,-h-5,h+5,-yGap,yGap];
      for(const r of used){
        xs.push(r.left-w/2-3.5-x,r.right+w/2+3.5-x);
        ys.push(r.top-h/2-2.5-y,r.bottom+h/2+2.5-y);
      }
      // Keep the indexes stable across small camera changes; bounds are
      // checked at placement, rather than pruning and renumbering slots.
      for(const dx of xs)for(const dy of ys)positions.push([dx,dy]);
    };
    if(prior>=basicCount)slide();
    const retained=place(prior);
    if(retained)return retained;
    for(let slot=0;slot<basicCount;slot++){
      if(slot===prior)continue;
      const p=place(slot);if(p)return p;
    }
    slide();
    const nearby=positions.slice(basicCount).map(([dx,dy],i)=>({slot:i+basicCount,d:dx*dx+dy*dy,dx,dy}))
      .filter(p=>Math.abs(p.dx)<=w+6 && Math.abs(p.dy)<=h+8)
      .sort((a,b)=>a.d-b.d || a.slot-b.slot);
    for(const {slot} of nearby){
      if(slot===prior)continue;
      const p=place(slot);if(p)return p;
    }
  });
}
