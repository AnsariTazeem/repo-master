/**
 * A finite pointer transition on top of the existing instanced draw. At rest only
 * the current target remains; rapid passes keep just the few outgoing glyphs
 * which are still settling. Time is in milliseconds, not frames.
 */
interface Mark { from: number; to: 0 | 1; started: number; weight: number }
export class MapHoverMotion {
  private readonly marks = new Map<number, Mark>();
  private target: number | undefined;
  private version = 0;

  /** Changes only when the displayed weights change, including a reduced-motion snap. */
  get revision(): number { return this.version; }

  forEachVisible(visit: (index: number, weight: number) => void): void {
    for (const [index, mark] of this.marks) if (mark.weight > 0) visit(index, mark.weight);
  }

  weight(index: number): number { return this.marks.get(index)?.weight ?? 0; }

  /** Returns true only while another rendered frame would change a mark. */
  update(target: number | undefined, now: number, reduced: boolean): boolean {
    if (reduced) {
      if (target !== this.target || this.marks.size !== (target === undefined ? 0 : 1) ||
          (target !== undefined && this.weight(target) !== 1)) {
        this.version++;
        this.marks.clear();
        if (target !== undefined) this.marks.set(target, {from: 1, to: 1, started: now, weight: 1});
      }
      this.target = target;
      return false;
    }

    let moving = false;
    for (const [index, mark] of this.marks) {
      const duration = mark.to ? 120 : 90;
      const t = Math.max(0, Math.min(1, (now - mark.started) / duration));
      const weight = t === 1 ? mark.to : mark.from + (mark.to - mark.from) * (1 - (1 - t) ** 3);
      if (mark.weight !== weight) this.version++;
      mark.weight = weight;
      if (t === 1 && !mark.to) this.marks.delete(index);
      else if (mark.weight !== mark.to) moving = true;
    }
    if (target === this.target) return moving;
    if (this.target !== undefined) {
      const last = this.marks.get(this.target);
      if (last && last.weight > 0) {
        this.marks.set(this.target, {from: last.weight, to: 0, started: now, weight: last.weight});
        moving = true;
      } else this.marks.delete(this.target);
    }
    if (target !== undefined) {
      const weight = this.weight(target);
      this.marks.set(target, {from: weight, to: 1, started: now, weight});
      if (weight < 1) moving = true;
    }
    this.target = target;
    return moving;
  }
}
