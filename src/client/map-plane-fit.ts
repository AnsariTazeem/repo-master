import type { Graph3dCluster, Vec3 } from './graph-3d.ts';

type Rectangle = { left: number; right: number; bottom: number; top: number };
type PlaneFrame = { center: Vec3; distance: number };

function regionBounds(cluster: Graph3dCluster): Rectangle | undefined {
  // The root bucket in Spatial has neither a drawn nor a labeled ring.
  if (cluster.bounds) return cluster.bounds;
  if (!cluster.name) return;
  const { center: [x, y], radius: r } = cluster.ring;
  return { left: x - r, right: x + r, bottom: y - r, top: y + r };
}

/** Fit the axis-aligned 2D drawing, not the 3D orbit's circumscribing sphere.
 * Include a folder's actual painted perimeter only in the unscoped overview:
 * zooming to an inspected file should not also zoom out to its whole folder.
 * Units in the padding budget are screen pixels, consistent across canvas sizes. */
export function fitMapPlane(points: readonly Vec3[], regions: readonly Graph3dCluster[],
  width: number, height: number, fov: number): PlaneFrame {
  const fallback: PlaneFrame = { center: [0, 0, 0], distance: 24 };
  if (![width, height, fov].every(Number.isFinite) || width <= 0 || height <= 0 || fov <= 0 || fov >= 175) return fallback;
  let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
  const include = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    xmin = Math.min(xmin, x); xmax = Math.max(xmax, x);
    ymin = Math.min(ymin, y); ymax = Math.max(ymax, y);
  };
  for (const [x, y] of points) include(x, y);
  for (const cluster of regions) {
    const b = regionBounds(cluster);
    if (b) { include(b.left, b.bottom); include(b.right, b.top); }
  }
  if (!Number.isFinite(xmin)) return fallback;
  const side = Math.min(24, width * .075);
  const top = Math.min(60, height * .24), bottom = Math.min(24, height * .1);
  const tan = Math.tan(fov * Math.PI / 360);
  const fit = (foot: number, head = top) => {
    // The same world-to-pixel scale applies on both axes of this front-facing plane.
    const worldPerPixel = Math.max((xmax - xmin + 3) / (width - 2 * side),
      (ymax - ymin + 3) / (height - head - foot));
    const distance = Math.max(24, worldPerPixel * height / (2 * tan));
    const step = 2 * distance * tan / height;
    const center: Vec3 = [(xmin + xmax) / 2, (ymin + ymax) / 2 + (head - foot) * step / 2, 0];
    return { center, distance };
  };
  const base = fit(bottom);
  // The floating coverage control needs a 44px touch target, plus its inset.
  // Keep the original framing when there is already room beside or below it.
  // Inspected files pass no regions: a focused camera must not jump for chrome.
  if (width <= 550 && regions.length) {
    const step = 2 * base.distance * tan / height;
    const foot = Math.min(60, height * .22);
    for (const cluster of regions) {
      const b = regionBounds(cluster);
      if (!b) continue;
      const right = width / 2 + (b.right - base.center[0]) / step;
      const lower = height / 2 - (b.bottom - base.center[1]) / step;
      if (right > width - 134 && lower > height - foot) {
        // Spatial captions sit above the rim, not on it. Preserve the top
        // landmark name when making room for the control at the opposite end.
        return fit(foot, cluster.bounds ? top : Math.min(72, height * .28));
      }
    }
  }
  return base;
}
