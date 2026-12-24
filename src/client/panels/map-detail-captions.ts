import type { Graph3dNode } from '../graph-3d.ts';
import type { DetailPlacement } from '../map-adaptive-labels.ts';

interface Painted { el: HTMLSpanElement; slot: number }
/** Only visible labels get DOM nodes. Text metrics are cached per drawing
 * inventory/font, never measured by forcing a layout per candidate. */
export class DetailCaptions {
  private painted = new Map<string, Painted>();
  private widths = new Map<string, number>();
  private context: CanvasRenderingContext2D | null = null;
  private fonts: { file: string; directory: string } | undefined;
  private host: HTMLElement | undefined;

  resetMetrics() { this.widths.clear(); this.fonts = undefined; }
  prepare(host: HTMLElement) {
    if (this.host !== host) {
      this.clear();
      this.host = host; this.resetMetrics();
      this.context = document.createElement('canvas').getContext('2d');
    }
    if (!this.fonts) {
      const style = getComputedStyle(host);
      this.fonts = {
        file: '550 11px ' + (style.getPropertyValue('--font-mono').trim() || '"JetBrains Mono", monospace'),
        directory: '550 12px ' + (style.getPropertyValue('--font-sans').trim() || '"Instrument Sans", sans-serif'),
      };
    }
  }
  measure(node: Graph3dNode, viewportWidth: number) {
    const key = node.kind + ':' + node.label;
    let width = this.widths.get(key);
    if (width === undefined) {
      const ctx = this.context;
      if (ctx && this.fonts) {
        ctx.font = this.fonts[node.kind];
        // Round conservatively; these captions have zero CSS letter spacing.
        width = Math.ceil(ctx.measureText(node.label).width) + 1;
      } else width = node.label.length * 10;
      this.widths.set(key, width);
    }
    return {width: Math.min(width, 190, Math.ceil(viewportWidth * .42)), height: node.kind === 'file' ? 15 : 17};
  }
  slot(id: string) { return this.painted.get(id)?.slot; }
  draw(placements: readonly DetailPlacement[], labelInk?: string, folderInks?: readonly string[]) {
    const host = this.host; if (!host) return;
    const visible = new Set<string>();
    for (const {node,rect,slot} of placements) {
      visible.add(node.id);
      let existing = this.painted.get(node.id);
      if (!existing) {
        const el = document.createElement('span');
        el.className = 'map-refined-label map-detail-label';
        el.setAttribute('aria-hidden','true');
        el.dataset.role = 'detail'; el.dataset.kind = node.kind; el.dataset.path = node.path;
        el.dataset.nodeId = node.id; el.textContent = node.label;
        host.appendChild(el);
        existing = {el,slot}; this.painted.set(node.id,existing);
      }
      existing.slot = slot;
      const {el} = existing;
      const offset = 'translate(' + Math.round(rect.left) + 'px,' + Math.round(rect.top) + 'px)';
      if (el.style.transform !== offset) el.style.transform = offset;
      const ink = node.kind === 'directory' ? folderInks?.[node.cluster] ?? labelInk : labelInk;
      if (el.dataset.ink !== (ink ?? '')) { el.style.color = ink ?? ''; el.dataset.ink = ink ?? ''; }
    }
    for (const [id,{el}] of this.painted) if (!visible.has(id)) { el.remove(); this.painted.delete(id); }
  }
  clear() {
    for (const {el} of this.painted.values()) el.remove();
    this.painted.clear();
  }
}
