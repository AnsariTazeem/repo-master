import { useEffect, useMemo, useRef, type RefObject } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { Vector3 } from 'three';
import type { Graph3dNode } from '../graph-3d.ts';
import { refinedLandmarks, placeRefinedLabel, type ScreenRect, type RefinedMark } from '../map-refined-frame.ts';
import { detailBudget, detailCandidates, labelLevel, placeDetailLabels, type LabelLevel } from '../map-adaptive-labels.ts';
import { DetailCaptions } from './map-detail-captions.ts';
import './map-refined-labels.css';

interface Props {
  mode:'2d'|'3d'; externalLandmarks:boolean; overviewDistance:RefObject<number>; barriers:RefObject<ScreenRect[]>;
  nodes:readonly Graph3dNode[]; selectedId?:string; prioritizeChanges:boolean;
  showLabels:boolean;showClusters:boolean; portal:RefObject<HTMLElement>;
  labelColor?:string; landmarkInks?:readonly string[]; selectedColor?:string; selectedWorldRadius?:number; selectedRingFactor?:number;
}
type Item={mark:RefinedMark; el:HTMLSpanElement; width:number; height:number; lastSlot:number};
const obstacles='.map3d-top > *, .map3d-card, .map3d-legend, .map-nav-panel, .map-coverage-note';

/** Small annotations on the existing WebGL graph. Its actual nodes, hit
 * regions, evidence, adjacent node preview and keyboard navigator stay primary. */
export function MapRefinedLabels({mode,externalLandmarks,overviewDistance,barriers,nodes,selectedId,prioritizeChanges,showLabels,showClusters,portal,labelColor,landmarkInks,selectedColor,selectedWorldRadius=0,selectedRingFactor=1.55}:Props) {
  const invalidate=useThree(s=>s.invalidate);
  const marks=useMemo(()=>refinedLandmarks(nodes,selectedId,showLabels,showClusters && !externalLandmarks),[nodes,selectedId,showLabels,showClusters,externalLandmarks]);
  const extra=useMemo(()=>detailCandidates(nodes,prioritizeChanges),[nodes,prioritizeChanges]);
  const details=useMemo(()=>new DetailCaptions(),[nodes,mode]);
  const level=useRef<LabelLevel>(0);
  useEffect(()=>{
    level.current=0;
    let live=true;
    void document.fonts?.ready.then(()=>{if(live){details.resetMetrics();invalidate();}});
    return ()=>{live=false;details.clear();};
  },[details,invalidate]);
  const items=useRef(new Map<string,Item>());
  const world=useMemo(()=>new Vector3(),[]);
  useEffect(()=>{
    const host=portal.current; if(!host) return;
    const ids=new Set(marks.map(m=>m.node.id));
    for(const [id,item] of items.current){if(!ids.has(id)){item.el.remove();items.current.delete(id);}}
    for(const mark of marks){
      let item=items.current.get(mark.node.id);
      if(!item){
        const el=document.createElement('span');
        el.className='map-refined-label';el.style.visibility='hidden';el.setAttribute('aria-hidden','true');
        host.appendChild(el); item={el,mark,width:0,height:0,lastSlot:0};items.current.set(mark.node.id,item);
      }
      const {el}=item; item.mark=mark; el.dataset.role=mark.role; el.dataset.path=mark.node.path; el.dataset.nodeId=mark.node.id;
      if(el.textContent!==mark.node.label) el.textContent=mark.node.label;
      el.style.color=(mark.role==='selected'?selectedColor:mark.node.kind==='directory'?landmarkInks?.[mark.node.cluster]??labelColor:labelColor)??'';
    }
    const measure=()=>{for(const i of items.current.values()){i.width=i.el.offsetWidth;i.height=i.el.offsetHeight;}invalidate();};
    let alive=true;measure(); void document.fonts?.ready.then(()=>{if(alive)measure();});
    return ()=>{alive=false;};
  },[marks,portal,labelColor,landmarkInks,selectedColor,invalidate]);
  useEffect(()=>{
    const host=portal.current, plot=host?.closest('.map3d');if(!plot||!host) return;
    // Re-measure UI only when it changes, not for every orbit frame.
    let timer=0;
    const measure=()=>{
      timer=0;const box=host.getBoundingClientRect();
      barriers.current=[...plot.querySelectorAll<HTMLElement>(obstacles)].filter(el=>el.getClientRects().length>0)
        .map(el=>{const r=el.getBoundingClientRect();return {left:r.left-box.left,top:r.top-box.top,right:r.right-box.left,bottom:r.bottom-box.top};});
      invalidate();
    };
    const request=()=>{timer ||= requestAnimationFrame(measure);};
    const onMutation=new MutationObserver(records=>{
      // Canvas coordinates/label transforms change during orbit; they do not
      // alter overlay bounds and must never perpetuate demand rendering.
      if(records.some(r=>r.target instanceof Element && (r.target===plot || r.target.closest('.map3d-top, .map3d-card, .map3d-legend, .map-nav-panel, .map-coverage-note')))) request();
    });
    onMutation.observe(plot,{childList:true,subtree:true,attributes:true,attributeFilter:['hidden','open','data-open','data-compact-panel']});
    const ro=new ResizeObserver(request);ro.observe(host);measure();
    return ()=>{onMutation.disconnect();ro.disconnect();cancelAnimationFrame(timer);};
  },[portal,barriers,invalidate]);
  useEffect(()=>{const all=items.current;return()=>{for(const item of all.values())item.el.remove();all.clear();};},[]);
  useFrame(({camera,size,controls})=>{
    if(!items.current.size && !showLabels) { details.clear(); return; }
    camera.updateMatrixWorld();
    const busy=[...barriers.current];
    const host=portal.current;
    const orbit=controls as unknown as { target?: Vector3 } | null;
    const distance=orbit?.target ? camera.position.distanceTo(orbit.target) : 0;
    const ratio=distance>0 ? overviewDistance.current/distance : 0;
    level.current=labelLevel(ratio,level.current);
    const budget=showLabels ? detailBudget(size.width,size.height,level.current) : 0;
    const omitted=new Set<string>();
    if(host && externalLandmarks && showClusters && (budget || marks.length)) {
      const b=host.getBoundingClientRect();
      for(const anchor of host.querySelectorAll<HTMLElement>('[data-folder-caption]')){
        if(anchor.style.visibility==='hidden') continue;
        const r=anchor.getBoundingClientRect();
        if(!r.width || !r.height) continue;
        busy.push({left:r.left-b.left,top:r.top-b.top,right:r.right-b.left,bottom:r.bottom-b.top});
        omitted.add('directory:'+anchor.dataset.folderCaption);
      }
    }
    for(const mark of marks) {
      const i=items.current.get(mark.node.id);if(!i)continue;
      world.fromArray(mode==='2d' ? mark.node.flat : mark.node.position).applyMatrix4(camera.matrixWorldInverse);
      const z=-world.z;
      const pixelRadius=mark.role==='selected' && z>0 ? Math.max(5,selectedWorldRadius*selectedRingFactor*size.height*camera.projectionMatrix.elements[5]/(2*z)) : 4;
      world.applyMatrix4(camera.projectionMatrix);
      const x=(world.x+1)*size.width/2, y=(1-world.y)*size.height/2;
      const candidate=world.z>=-1 && world.z<=1
        ? placeRefinedLabel(x,y,i.width,i.height,size,busy,i.lastSlot,pixelRadius,true) : undefined;
      if(candidate){
        omitted.add(mark.node.id);
        const {rect,slot}=candidate;busy.push(rect);i.lastSlot=slot;
        const transform='translate('+Math.round(rect.left)+'px,'+Math.round(rect.top)+'px)';
        if(i.el.style.transform!==transform)i.el.style.transform=transform;
      }
      const visibility=candidate?'visible':'hidden';if(i.el.style.visibility!==visibility)i.el.style.visibility=visibility;
    }
    if(!budget || !host) { details.clear(); return; }
    details.prepare(host);
    const placements=placeDetailLabels(extra,size,budget,busy,omitted,showClusters,node=>{
      world.fromArray(mode==='2d' ? node.flat : node.position).applyMatrix4(camera.matrixWorldInverse);
      const depth=-world.z;
      if(depth<=0) return;
      const radius=Math.max(4,node.size * (node.kind==='directory'?2:1) * size.height * camera.projectionMatrix.elements[5]/(2*depth));
      world.applyMatrix4(camera.projectionMatrix);
      if(world.z < -1 || world.z > 1) return;
      return {x:(world.x+1)*size.width/2,y:(1-world.y)*size.height/2,radius};
    },node=>details.measure(node,size.width),node=>details.slot(node.id));
    details.draw(placements,labelColor,landmarkInks);
  });
  return null;
}
