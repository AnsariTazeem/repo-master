export interface CameraPoint {
  x: number;
  y: number;
}

export interface CameraFrame {
  /** Scroll offsets that centre the highlighted files in the visible area. */
  left: number;
  top: number;
}

/**
 * Where to scroll a map so the box around the highlighted points sits in the middle of the viewport.
 * Offsets never go below zero or past the end of the content.
 */
export function frameOffsets(
  points: readonly CameraPoint[],
  content: { width: number; height: number },
  viewport: { width: number; height: number },
): CameraFrame {
  if (!points.length) return { left: 0, top: 0 };
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const centreX = (Math.min(...xs) + Math.max(...xs)) / 2;
  const centreY = (Math.min(...ys) + Math.max(...ys)) / 2;
  const clamp = (value: number, limit: number) => Math.max(0, Math.min(limit, value));
  return {
    left: clamp(centreX - viewport.width / 2, content.width - viewport.width),
    top: clamp(centreY - viewport.height / 2, content.height - viewport.height),
  };
}
