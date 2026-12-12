/** A node as seen on screen: centre in pixels, drawn radius in pixels and distance from the camera. */
export interface ScreenNode {
  index: number;
  x: number;
  y: number;
  radius: number;
  depth: number;
}

/** Smallest pick radius in pixels, so small or distant nodes stay easy to hit. */
export const minPickRadius = 9;
/** Extra pixels around the drawn node that still count as a hit. */
export const pickSlack = 3;

/**
 * The node under the cursor. A node is hit when the cursor is within its drawn radius plus a small slack
 * (never less than `minPickRadius`). Of the hits the one nearest to the cursor wins; equal distances go to the node closer to the camera.
 */
export function pickNode(cursor: { x: number; y: number }, nodes: Iterable<ScreenNode>): number | undefined {
  let best: ScreenNode | undefined;
  let bestDistance = Infinity;
  for (const node of nodes) {
    const distance = Math.hypot(node.x - cursor.x, node.y - cursor.y);
    if (distance > Math.max(node.radius + pickSlack, minPickRadius)) continue;
    if (distance < bestDistance - 1e-6 || (Math.abs(distance - bestDistance) <= 1e-6 && best && node.depth < best.depth)) {
      best = node;
      bestDistance = distance;
    }
  }
  return best?.index;
}

/** The nodes nearest to the cursor within `range` pixels, closest first. */
export function nearestNodes(cursor: { x: number; y: number }, nodes: Iterable<ScreenNode>, count: number, range: number): number[] {
  const ranked: Array<[number, number]> = [];
  for (const node of nodes) {
    const distance = Math.hypot(node.x - cursor.x, node.y - cursor.y);
    if (distance < range) ranked.push([distance, node.index]);
  }
  return ranked.sort((left, right) => left[0] - right[0]).slice(0, count).map(([, index]) => index);
}

/** Where a hover label sits relative to its node, and the leader line from the node's edge to the label. */
export function labelPlacement(
  node: { x: number; y: number; radius: number },
  label: { width: number; height: number },
  area: { width: number; height: number },
  gap = 22,
): { left: number; top: number; line: { x1: number; y1: number; x2: number; y2: number } } {
  const right = node.x + node.radius + gap + label.width <= area.width || node.x - node.radius - gap - label.width < 0;
  const up = node.y - node.radius - gap - label.height >= 0;
  const left = right ? node.x + node.radius + gap : node.x - node.radius - gap - label.width;
  const top = up ? node.y - node.radius - gap - label.height / 2 : node.y + node.radius + gap - label.height / 2;
  const anchorX = right ? left : left + label.width;
  const anchorY = top + label.height / 2;
  const length = Math.hypot(anchorX - node.x, anchorY - node.y) || 1;
  const start = Math.min(node.radius, length - 1);
  return {
    left,
    top,
    line: {
      x1: node.x + ((anchorX - node.x) / length) * start,
      y1: node.y + ((anchorY - node.y) / length) * start,
      x2: anchorX,
      y2: anchorY,
    },
  };
}
