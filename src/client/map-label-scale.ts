import { cameraFov, frameDistance, type Graph3d } from './graph-3d.ts';
import { fitMapPlane } from './map-plane-fit.ts';
import { refinedFrame } from './map-refined-frame.ts';

/** Reading scale only. Deep links can open a selected file without ever displaying
 * the unscoped overview, and a selection can survive a layout/projection change. */
export function fallbackLabelOverview(graph: Graph3d, mode: '2d' | '3d', width: number, height: number): number {
  const aspect = width > 0 && height > 0 ? width / height : 1;
  if (mode === '2d') {
    return Math.min(395, fitMapPlane(graph.nodes.map(n => n.flat), graph.clusters, width, height, cameraFov).distance);
  }
  if (graph.layout === 'refined') {
    return Math.min(395, refinedFrame(graph.nodes.map(n => n.position), [.35, .25, .9], cameraFov, aspect).distance);
  }
  const highlights = graph.nodes.filter(n => n.kind === 'file' && n.status !== 'other');
  const points = (highlights.length ? highlights : graph.nodes).map(n => n.position);
  return Math.min(395, frameDistance(points).distance / Math.min(1, Math.max(.1, aspect)));
}
