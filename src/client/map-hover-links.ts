import type { Graph3dEdge } from './graph-3d.ts';
import type { MapHoverMotion } from './map-hover-motion.ts';

type Kind = Graph3dEdge['kind'];
type Inks = Readonly<Record<Kind, readonly number[]>>;

/**
 * A transient layer on the already-filtered, rendered edge batch. It has no
 * selection, camera, path or graph mutation API. Sharing a folder or being
 * close on screen is not a code reference: every highlighted line is an
 * existing, typed edge directly incident to the hovered marker.
 */
export class MapHoverLinks {
  private readonly incident = new Map<number, number[]>();
  private readonly ends: readonly (readonly [number, number])[];
  private readonly edges: readonly Pick<Graph3dEdge, 'kind'>[];
  private readonly base: Float32Array;
  private touched = new Map<number, number>();
  private next = new Map<number, number>();
  private readonly nearby = new Map<number, number>();
  private revision = -1;
  private enabled = false;
  private strength = 0;

  constructor(edges: readonly Pick<Graph3dEdge, 'kind'>[], ends: readonly (readonly [number, number])[]) {
    this.edges = edges;
    this.ends = ends;
    this.base = new Float32Array(edges.length * 6);
    for (const [edge, [a, b]] of ends.entries()) {
      if (a < 0 || b < 0 || a === b) continue;
      for (const node of [a, b]) {
        const existing = this.incident.get(node);
        if (existing) existing.push(edge);
        else this.incident.set(node, [edge]);
      }
    }
  }

  /** Called after a real selection/theme/filter change repaints the batch. */
  setBase(colors: Float32Array): void {
    this.base.set(colors);
    this.revision = -1;
  }

  contextFade(index: number): number {
    return Math.max(0, this.strength - (this.nearby.get(index) ?? 0));
  }

  /** No edge upload at rest. While moving, cost follows incident edges, not the whole repo. */
  update(colors: Float32Array, motion: MapHoverMotion, enabled: boolean, inks: Inks): boolean {
    if (this.revision === motion.revision && this.enabled === enabled) return false;
    this.revision = motion.revision;
    this.enabled = enabled;
    this.nearby.clear();
    this.next.clear();
    this.strength = 0;
    if (enabled) motion.forEachVisible((node, weight) => {
      const incident = this.incident.get(node);
      if (!incident) return;
      this.strength = Math.max(this.strength, weight);
      for (const edge of incident) {
        this.next.set(edge, Math.max(this.next.get(edge) ?? 0, weight));
        const [a,b] = this.ends[edge];
        this.nearby.set(a, Math.max(this.nearby.get(a) ?? 0, weight));
        this.nearby.set(b, Math.max(this.nearby.get(b) ?? 0, weight));
      }
    });
    const changed = this.touched.size > 0 || this.next.size > 0;
    for (const edge of this.touched.keys()) {
      if (this.next.has(edge)) continue;
      const p = edge * 6;
      colors.set(this.base.subarray(p, p + 6), p);
    }
    for (const [edge, weight] of this.next) {
      const kind = this.edges[edge].kind, accent = inks[kind];
      // Folder scaffolding is deliberately quieter than an evidenced reference.
      const mix = weight * (kind === 'parent' ? 0.66 : 0.92);
      for (let j = 0; j < 6; j++) {
        const offset = edge * 6 + j, base = this.base[offset];
        colors[offset] = base + (accent[j % 3] - base) * mix;
      }
    }
    [this.touched, this.next] = [this.next, this.touched];
    return changed;
  }
}
