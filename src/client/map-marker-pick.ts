import { InstancedMesh, Raycaster, Vector2, type Intersection, type PerspectiveCamera } from 'three';

interface ViewportPoint { x: number; y: number; box: { width: number; height: number } }
interface MarkerBatch { mesh: InstancedMesh | null; nodes: readonly number[] }

/** Intersect triangles and instance transforms from the actual draw. Rings
 * and tile interiors are not geometry targets. Runs only on pointer input. */
export class RenderedMarkerPicker {
  private ray = new Raycaster();
  private ndc = new Vector2();
  private hits: Intersection[] = [];

  at(at: ViewportPoint, camera: PerspectiveCamera, batches: readonly MarkerBatch[],
    eligible: (index: number) => boolean): number | undefined {
    if (!(at.box.width > 0 && at.box.height > 0)) return;
    this.ndc.set(2*at.x/at.box.width - 1, 1 - 2*at.y/at.box.height);
    this.ray.setFromCamera(this.ndc, camera);
    // Clip in camera-space depth, not distance along the off-axis ray.
    const d = this.ray.ray.direction, m = camera.matrixWorldInverse.elements;
    const depthScale = -(m[2]*d.x + m[6]*d.y + m[10]*d.z);
    if (depthScale <= 0) return;
    this.ray.near = camera.near / depthScale;
    this.ray.far = camera.far / depthScale;
    let best: number | undefined, closest = Infinity;
    for (const batch of batches) {
      if (!batch.mesh?.visible) continue;
      this.hits.length = 0;
      // R3F automatic events are disabled. Explicitly test just the two
      // marker batches, not overlays, edges, or decorative geometry.
      InstancedMesh.prototype.raycast.call(batch.mesh, this.ray, this.hits);
      for (const hit of this.hits) {
        const index = hit.instanceId === undefined ? undefined : batch.nodes[hit.instanceId];
        if (index !== undefined && hit.distance < closest && eligible(index)) {
          closest = hit.distance; best = index;
        }
      }
    }
    this.hits.length = 0;
    return best;
  }
}
type Rect = { left:number; top:number; right:number; bottom:number };
/** Clip visible text to its element, excluding padding and clipped overflow. */
export function captionContains(x:number,y:number,element:Rect,text:Rect):boolean {
  return x >= Math.max(element.left,text.left) && x < Math.min(element.right,text.right)
    && y >= Math.max(element.top,text.top) && y < Math.min(element.bottom,text.bottom);
}
