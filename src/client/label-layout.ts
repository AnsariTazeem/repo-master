export interface LabelRequest {
  id: string;
  text: string;
  x: number;
  y: number;
  /** Distance from the node centre to the label baseline when placed below, and above it. */
  below: number;
  above: number;
  /** Higher priority labels are placed first and keep their position. */
  priority: number;
}

export interface PlacedLabel {
  /** Horizontal shift from the node centre that keeps the text inside the canvas. */
  dx: number;
  /** Baseline offset from the node centre. */
  dy: number;
}

const charWidth = 7.4;
const lineHeight = 15;
const margin = 6;

export interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const overlaps = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/**
 * Places labels so each one stays fully inside the canvas and none covers another. Areas in `reserved`, such as controls drawn over the canvas, stay clear. A label tries below its node,
 * above it, then further out; one that fits nowhere is left out, and the node keeps its accessible name.
 */
export function placeLabels(requests: readonly LabelRequest[], width: number, height: number, reserved: readonly Box[] = []): Map<string, PlacedLabel> {
  const placed = new Map<string, PlacedLabel>();
  const taken: Box[] = reserved.map((box) => ({ left: box.left - margin, right: box.right + margin, top: box.top - margin, bottom: box.bottom + margin }));
  const ordered = [...requests].sort((a, b) => b.priority - a.priority);
  for (const request of ordered) {
    const half = (request.text.length * charWidth) / 2 + 2;
    if (half * 2 > width - margin * 2) continue;
    const left = Math.min(Math.max(request.x - half, margin), width - margin - half * 2);
    const dx = left + half - request.x;
    for (const dy of [request.below, -request.above, request.below + lineHeight, -request.above - lineHeight]) {
      const baseline = request.y + dy;
      const box: Box = { left, right: left + half * 2, top: baseline - lineHeight + 3, bottom: baseline + 4 };
      if (box.top < margin || box.bottom > height - margin) continue;
      if (taken.some((other) => overlaps(box, other))) continue;
      taken.push(box);
      placed.set(request.id, { dx, dy });
      break;
    }
  }
  return placed;
}
