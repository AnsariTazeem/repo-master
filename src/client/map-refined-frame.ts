import type { Graph3dNode, Vec3 } from './graph-3d.ts';

const dot = (a: Vec3, b: Vec3) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
const normalized = (v: Vec3, fallback: Vec3): Vec3 => {
  const length=Math.hypot(...v);
  return Number.isFinite(length) && length>1e-8 ? [v[0]/length,v[1]/length,v[2]/length] : fallback;
};

/** Fit the given inventory, looking along the existing orbit ray. No node
 * movement, new graph links, layout heuristic or persistent camera state. */
export function refinedFrame(points: readonly Vec3[], cameraRay: Vec3, fovDegrees: number, aspect: number): { center: Vec3; distance: number } {
  const view=normalized(cameraRay,[0,0,1]), right=normalized(cross([0,1,0],view),[1,0,0]), up=cross(view,right);
  const tanV=Math.tan((Number.isFinite(fovDegrees) && fovDegrees>1 && fovDegrees<175 ? fovDegrees : 50)*Math.PI/360);
  const tanH=tanV*(Number.isFinite(aspect) && aspect>0 ? aspect : 1);
  const projected:Vec3[]=[];
  const min=[Infinity,Infinity,Infinity], max=[-Infinity,-Infinity,-Infinity];
  for(const p of points) {
    if(!p.every(Number.isFinite)) continue;
    const q:Vec3=[dot(p,right),dot(p,up),dot(p,view)];
    projected.push(q);
    for(let j=0;j<3;j++){min[j]=Math.min(min[j],q[j]);max[j]=Math.max(max[j],q[j]);}
  }
  if(!projected.length) return {center:[0,0,0],distance:14};
  const [cx,cy,cz]=min.map((v,i)=>(v+max[i])/2);
  // Rows at the top of the plot contain controls. Leave headroom for those
  // and a few pixels for glyphs/labels; do not pay a whole bounding sphere
  // in extra distance for subjects closer to the camera.
  let distance=14;
  for(const [x,y,z] of projected) distance=Math.max(distance,z-cz+Math.max((Math.abs(x-cx)+1.6)/(.88*tanH),(Math.abs(y-cy)+1.6)/(.77*tanV)));
  const adjustedY=cy + .035*distance*tanV;
  const axis=(i:0|1|2)=>right[i]*cx + up[i]*adjustedY + view[i]*cz;
  const center:Vec3=[axis(0),axis(1),axis(2)];
  return {center,distance};
}

export type RefinedMark = { node: Graph3dNode; role: 'selected'|'folder' };
/** Label only real visible directory anchors. A large hidden subtree must
 * not produce an orphan label; ties stay stable while the camera rotates. */
export function refinedLandmarks(nodes: readonly Graph3dNode[], selectedId: string|undefined, labels: boolean, folders: boolean): RefinedMark[] {
  const counts=new Map<number,number>(), byId=new Map<string,Graph3dNode>();
  const roots:Graph3dNode[]=[];
  for(const n of nodes){
    byId.set(n.id,n);
    if(n.kind==='file') counts.set(n.cluster,(counts.get(n.cluster)??0)+1);
    else if(n.path && !n.path.includes('/')) roots.push(n);
  }
  const selected=selectedId ? byId.get(selectedId) : undefined;
  const result:RefinedMark[]=[], used=new Set<string>();
  const add=(n:Graph3dNode|undefined,role:RefinedMark['role'])=>{
    if(n&&!used.has(n.id)){used.add(n.id);result.push({node:n,role});}
  };
  // Dedicate the first placements to structural landmarks. Neither pointer
  // proximity nor a selected file changes which top-level names are shown.
  if(folders){
    roots.sort((a,b)=>(counts.get(b.cluster)??0)-(counts.get(a.cluster)??0) || (a.path<b.path?-1:a.path>b.path?1:0));
    for(const root of roots.slice(0,12)) add(root,'folder');
  }
  if(labels) add(selected,'selected');
  return result;
}

export type ScreenRect = { left:number; top:number; right:number; bottom:number };
const overlap = (a:ScreenRect,b:ScreenRect,pad:number) => a.left < b.right+pad && a.right > b.left-pad && a.top < b.bottom+pad && a.bottom > b.top-pad;
/** Try a previously occupied side first to avoid dancing as the map orbits. */
export function placeRefinedLabel(x:number,y:number,width:number,height:number,viewport:{width:number;height:number},used:readonly ScreenRect[],priorSlot=0,radius=4,allowDiagonals=false): { rect: ScreenRect; slot:number }|undefined {
  if(![x,y,width,height,viewport.width,viewport.height,radius].every(Number.isFinite)||width<=0||height<=0||x<0||y<0||x>viewport.width||y>viewport.height) return;
  const gap=Math.max(5,radius+4);
  const candidates=[[x+gap,y-height/2],[x-width-gap,y-height/2],[x-width/2,y-height-gap],[x-width/2,y+gap]];
  if(allowDiagonals) {
    // The extra half-line clears captions on the left/right of the anchor,
    // including their collision margins, rather than testing the same slots.
    const rise=gap + height / 2;
    candidates.push([x+gap,y-height-rise],[x-width-gap,y-height-rise],[x+gap,y+rise],[x-width-gap,y+rise]);
  }
  const order=[priorSlot,...candidates.map((_,i)=>i).filter(i=>i!==priorSlot)];
  for(const slot of order) {
    const anchor=candidates[slot]; if(!anchor) continue;
    const [left,top]=anchor,rect={left,top,right:left+width,bottom:top+height};
    if(left<5 || top<5 || rect.right>viewport.width-5 || rect.bottom>viewport.height-5 || used.some(other=>overlap(other,rect,4))) continue;
    return {rect,slot};
  }
}

/** Evaluate a bounded set of nearby upright viewpoints on wide, populated
 * overviews. We compare actual projected spread (not node order or data
 * labels); an outlier alone doesn't win. No continuous camera steering. */
export function chooseRefinedOverviewRay(points:readonly Vec3[], defaultRay:Vec3, fov:number, aspect:number):Vec3 {
  if(points.length<8||aspect<1.35||!Number.isFinite(aspect)) return defaultRay;
  const base=normalized(defaultRay,[0,0,1]);
  const yaw=Math.atan2(base[0],base[2]), pitch=Math.asin(Math.max(-1,Math.min(1,base[1])));
  const t=Math.tan((fov>1&&fov<175?fov:50)*Math.PI/360);
  // Cost is capped even when a repository contains thousands of objects.
  const subjects=points.filter((p,i)=>i%Math.max(1,Math.ceil(points.length/192))===0&&p.every(Number.isFinite));
  if(subjects.length<8)return defaultRay;
  const score=(ray:Vec3)=>{
    const {center,distance}=refinedFrame(subjects,ray,fov,aspect);
    const right=normalized(cross([0,1,0],ray),[1,0,0]),up=cross(ray,right);
    let sx=0,sy=0,xx=0,yy=0,xy=0,l=Infinity,r=-Infinity;
    const dx=dot(center,right),dy=dot(center,up),dz=dot(center,ray);
    for(const p of subjects){
      const depth=(distance+dz-dot(p,ray))*t;
      const x=(dot(p,right)-dx)/depth,y=(dot(p,up)-dy)/depth;
      sx+=x;sy+=y;xx+=x*x;yy+=y*y;xy+=x*y;l=Math.min(l,x);r=Math.max(r,x);
    }
    const n=subjects.length,vx=Math.max(0,xx/n-(sx/n)**2),vy=Math.max(0,yy/n-(sy/n)**2),cov=xy/n-sx*sy/(n*n);
    // The square-root area of the central distribution rewards separation on
    // BOTH axes, while modest horizontal reach favors the laptop split pane.
    return .55*Math.sqrt(Math.sqrt(Math.max(0,vx*vy-cov*cov)))+.35*Math.sqrt(vx)+.10*(r-l)/4;
  };
  const initialScore=score(base);let best=initialScore,bestRay=defaultRay;
  for(const deltaPitch of [0,22,43])for(const deltaYaw of [0,-30,30,-54,54]){
    if(deltaPitch===0&&deltaYaw===0)continue;
    const a=yaw+deltaYaw*Math.PI/180,b=Math.max(-1.15,Math.min(1.15,pitch+deltaPitch*Math.PI/180));
    const ray:Vec3=[Math.sin(a)*Math.cos(b),Math.sin(b),Math.cos(a)*Math.cos(b)];
    if(dot(base,ray)<.53)continue;
    const quality=score(ray)*(1-.035*(Math.abs(deltaYaw)/54+Math.abs(deltaPitch)/43));
    if(quality>best){best=quality;bestRay=ray;}
  }
  // The familiar viewing angle wins close calls.
  return best>initialScore*1.12 ? bestRay : defaultRay;
}

/** Focus remains contextual rather than magnifying a single large node to
 * fill the viewport. This is a lower bound: the neighbourhood still wins
 * if it needs MORE distance to fit. */
export function refinedFocusDistance(neighbourhoodDistance:number,overviewDistance:number):number {
  return Math.max(neighbourhoodDistance,Math.min(115,overviewDistance*.43));
}
