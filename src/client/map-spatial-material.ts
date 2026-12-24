import type { Graph3dEdge, Graph3dNode, NodeStatus } from './graph-3d.ts';

type Kind = Graph3dNode['kind'];
type Theme = 'light' | 'dark';
type Colors = Record<NodeStatus, string>;
type EdgeColors = Record<Graph3dEdge['kind'], string>;
export type SpatialEmphasis = 'selected' | 'highlighted' | 'context' | 'muted';

interface SpatialInk extends Colors, EdgeColors {
  background: string;
  directory: string;
  label: string;
  selected: string;
  muted: Colors & { directory: string };
  edgeMuted: EdgeColors;
  edgeSelected: EdgeColors;
}

/**
 * Warm paper by day; neutral black at night, as in the original map.
 * A file's recorded status always takes precedence over its folder tint.
 * The legend and the unlit materials use the same sRGB inks.
 */
const darkMarks = {
  changed: '#ff665c', added: '#41d68c', deleted: '#c6b7ce',
  impacted: '#ffb53e', other: '#92a2b2', directory: '#a7bfce',
  selected: '#f6f8fb', label: '#cad4de',
  muted: {
    changed: '#b65b56', added: '#499d73', deleted: '#847b8d',
    impacted: '#b88844', other: '#718191', directory: '#788f9e',
  },
  parent: '#414c59', impact: '#b2823e',
  edgeMuted: { parent: '#2c343d', impact: '#726044' },
  edgeSelected: { parent: '#8da0b4', impact: '#f1b355' },
} as const;

export const spatialInk: Readonly<Record<Theme, Readonly<SpatialInk>>> = {
  light: {
    background: '#f4f3ef', selected: '#1e3237', label: '#52616a',
    changed: '#a24c40', added: '#257350', deleted: '#805584',
    impacted: '#8b6326', other: '#5b6b75', directory: '#50686d',
    muted: {
      changed: '#9b7267', added: '#668574', deleted: '#8b7b8e',
      impacted: '#917e5d', other: '#7b878c', directory: '#778487',
    },
    parent: '#a8b2b4', impact: '#996b31',
    edgeMuted: { parent: '#c3caca', impact: '#a79274' },
    edgeSelected: { parent: '#687b82', impact: '#71491e' },
  },
  dark: { ...darkMarks, background: '#0a0a0a' },
};

export function spatialNodeColor(ink: SpatialInk, kind: Kind, status: NodeStatus, muted: boolean): string {
  const color = muted ? ink.muted : ink;
  return color[kind === 'directory' ? 'directory' : status];
}

/**
 * Compress the old display range, not the underlying measurement. Large
 * changed files remain visibly larger without swallowing their neighbours.
 * Filtering/visibility stays with the renderer; no datum is culled here.
 */
export function spatialNodeScale(size: number, kind: Kind, emphasis: SpatialEmphasis): number {
  const radius = kind === 'directory' ? size * 1.08 : 0.20 + 0.74 * size;
  // A small diff still needs a visible target in a full-repository overview.
  // The additive base preserves size differences, unlike clamping every small file alike.
  if (kind === 'file' && emphasis === 'highlighted') return 0.93 + 0.60 * radius;
  if (kind === 'file' && emphasis === 'selected') return 1.00 + 0.65 * radius;
  return radius * (emphasis === 'selected' ? 1.36 : emphasis === 'highlighted' ? 1.18 : emphasis === 'muted' ? 0.82 : 1);
}

/** Actual containment is cool; a recorded impact edge is warm, including when de-emphasised. */
export function spatialEdgeColor(ink: SpatialInk, kind: Graph3dEdge['kind'], emphasis: 'selected' | 'context' | 'muted'): string {
  return (emphasis === 'selected' ? ink.edgeSelected : emphasis === 'muted' ? ink.edgeMuted : ink)[kind];
}
