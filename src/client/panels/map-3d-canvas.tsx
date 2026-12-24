import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { Html, OrbitControls } from '@react-three/drei';
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  DynamicDrawUsage,
  MOUSE,
  Object3D,
  Sphere,
  TOUCH,
  Vector3,
  type InstancedMesh,
  type LineBasicMaterial,
  type LineSegments,
  type Mesh,
  type PerspectiveCamera,
} from 'three';
import {
  bfsDistances,
  boundingRadius,
  cameraFov,
  focusNeighbourhood,
  frameDistance,
  graph3dLimits,
  type Vec3,
  initialCameraPosition,
  nodeSize,
  type Graph3d,
  type Graph3dEdge,
  directoryId,
} from '../graph-3d.ts';
import { RenderedMarkerPicker, captionContains } from '../map-marker-pick.ts';
import { MapHoverMotion } from '../map-hover-motion.ts';
import { createPointerSamples } from '../map-pointer-samples.ts';
import { MapHoverLinks } from '../map-hover-links.ts';
import { visibleFolderFileCounts, mapHoverText } from '../map-hover.ts';
import './map-hover.css';
import { assignFolderFamilies, folderInk, folderNodeInk } from '../map-folder-identity.ts';
import { placeAtlasFolderLabels } from '../map-folder-labels.ts';
import { createPlaneStrokes } from '../map-plane-strokes.ts';
import { fitMapPlane } from '../map-plane-fit.ts';
import { fallbackLabelOverview } from '../map-label-scale.ts';
import { spatialInk, spatialNodeScale, spatialEdgeColor } from '../map-spatial-material.ts';
import { chooseRefinedOverviewRay, refinedFocusDistance, refinedFrame, type ScreenRect } from '../map-refined-frame.ts';
import { MapRefinedLabels } from './map-refined-labels.tsx';
import './map-surface.css';
import { writeEdgePositions } from '../edge-lines.ts';
import { placeMapTooltip } from '../map-tooltip-placement.ts';
import { pickNode, type ScreenNode } from '../node-pick.ts';

export type MapMode = '2d' | '3d';

export interface Map3dCanvasProps {
  graph: Graph3d;
  theme?: 'light' | 'dark';
  /** Prefer changed-file captions when a merged PR is open. */
  prioritizeChanges: boolean;
  visible: ReadonlySet<string>;
  edges: readonly Graph3dEdge[];
  /** Files that carry a change or an impact; everything else dims while any exist. */
  highlighted: ReadonlySet<string>;
  /** Changes when the highlighted set changes, so the camera frames it again. */
  frameKey: string;
  /** A folder's visible nodes take priority over a PR-wide frame. */
  focusFrameKey?: string;
  scopedFolder?: string;
  /** Increment to return to the current context after orbiting or panning. */
  resetFrameToken?: number;
  selectedId?: string;
  /** Node of a file cited in the chat; it gets the hover ring while its chip is active. */
  citedId?: string;
  lines: ReadonlyMap<string, number>;
  showLabels: boolean;
  showEdges: boolean;
  showClusters: boolean;
  /** `2d` lays the same nodes out on a plane and looks straight down at it. */
  mode: MapMode;
  reducedMotion: boolean;
  onSelect: (path: string) => void;
  onReady: () => void;
}

const easeSpeed = 4;
const easeSeconds = 2;
const growSeconds = 0.5;
const growStagger = 0.12;
const flySeconds = 0.8;
const settled = 0.002;
interface OrbitControlsImpl {
  target: Vector3;
  update: () => void;
}
const hoverScale = 1.25;
const ringSegments = 72;
const orbitMouse = { LEFT: MOUSE.ROTATE, MIDDLE: MOUSE.DOLLY, RIGHT: MOUSE.PAN };
const flatMouse = { LEFT: MOUSE.PAN, MIDDLE: MOUSE.DOLLY, RIGHT: MOUSE.PAN };
const orbitTouch = { ONE: TOUCH.ROTATE, TWO: TOUCH.DOLLY_PAN };
const flatTouch = { ONE: TOUCH.PAN, TWO: TOUCH.DOLLY_PAN };
const spaceView: Vec3 = [0.35, 0.25, 0.9];
const atlasView: Vec3 = [0.30, 0.95, 0.78];
const planeView: Vec3 = [0, 0, 1];
const positionOf = (node: Graph3d['nodes'][number], mode: MapMode): Vec3 => (mode === '2d' ? node.flat : node.position);

export default function Map3dCanvas(props: Map3dCanvasProps) {
  const radius = useMemo(() => boundingRadius(props.graph.nodes.map((node) => node.position)), [props.graph]);
  const position = useMemo(() => initialCameraPosition(radius), [radius]);
  const labelLayer = useRef<HTMLDivElement>(null as unknown as HTMLDivElement);
  const hoverLabel = useRef<HTMLDivElement>(null);
  const userOrbited = useRef(false);
  const flat = props.mode === '2d';
  return (
    <>
    <div ref={labelLayer} className="map3d-labels" />
    <div ref={hoverLabel} className="map3d-hover map-refined-hover" hidden role="presentation">
      <svg className="map3d-hover-leader" aria-hidden="true">
        <line />
      </svg>
      <span className="map-hover-card">
        <span className="map3d-hover-name" /><span className="map-hover-detail" /><span className="map-hover-path" />
      </span>
    </div>
    <Canvas
      frameloop="demand"
      dpr={[1, 1.5]}
      camera={{ position: [...position], fov: cameraFov, near: 0.1, far: 1000 }}
      gl={{ antialias: true, alpha: true }}
      aria-label={`Repository files as a ${flat ? '2D' : '3D'} graph`}
      onCreated={props.onReady}
    >
      <color attach="background" args={[spatialInk[props.theme ?? 'light'].background]} />
      <Scene {...props} labelLayer={labelLayer} hoverLabel={hoverLabel} userOrbited={userOrbited} />
      <OrbitControls
        makeDefault
        onStart={() => { userOrbited.current = true; }}
        enableDamping
        dampingFactor={0.1}
        maxDistance={400}
        enableRotate={!flat}
        mouseButtons={flat ? flatMouse : orbitMouse}
        touches={flat ? flatTouch : orbitTouch}
      />
      <CountDrawnFrames />
    </Canvas>
    </>
  );
}

function Scene({ labelLayer, hoverLabel, userOrbited, graph, visible, edges, highlighted, theme='light', prioritizeChanges, frameKey, focusFrameKey, scopedFolder, resetFrameToken = 0, selectedId, citedId, lines, showLabels, showEdges, showClusters, mode, reducedMotion, onSelect }: Map3dCanvasProps & { userOrbited: RefObject<boolean>; labelLayer: RefObject<HTMLElement>; hoverLabel: RefObject<HTMLDivElement | null> }) {
  const { invalidate, camera, gl, controls, size: viewport } = useThree();
  const refined = graph.layout === 'refined' && mode === '3d';
  // Two instanced draws for the graph, not a mesh per marker. Directories are
  // diamonds, so a user need not perceive a hue to tell them apart from files.
  const folderMesh = useRef<InstancedMesh>(null);
  const batches = useMemo(() => {
    const fileIds:number[]=[], folderIds:number[]=[];
    const slot = Int32Array.from(graph.nodes, (n,i) => n.kind === 'directory'
      ? ~(folderIds.push(i)-1) : fileIds.push(i)-1);
    return { files:fileIds.length, folders:folderIds.length, slot, fileIds, folderIds };
  }, [graph.nodes]);
  const familyByName = useMemo(() => assignFolderFamilies(graph.clusters.map(c => c.name)), [graph.clusters]);
  const familyByCluster = useMemo(() => graph.clusters.map(c => familyByName.get(c.name)), [graph.clusters, familyByName]);
  const landmarkInks = useMemo(() => familyByCluster.map(family => folderInk(theme, family).label), [theme, familyByCluster]);
  const spatial = spatialInk[theme];
  const drawn=useMemo(()=>graph.nodes.filter(n=>visible.has(n.id)),[graph,visible]);
  const folderCounts = useMemo(() => visibleFolderFileCounts(drawn), [drawn]);
  const selectedRing=useRef<Mesh>(null);
  const mesh = useRef<InstancedMesh>(null);
  const ring = useRef<Mesh>(null);
  const hoverMaterial = useRef<import('three').MeshBasicMaterial>(null);
  const hoverMotion = useMemo(() => new MapHoverMotion(), [graph]);
  const hoverGlint = useMemo(() => new Color('#ffffff'), []);
  const clusterRings = useRef<LineSegments>(null);
  const ringMaterial = useRef<LineBasicMaterial>(null);
  const [hovered, setHovered] = useState<number>();
  const count = graph.nodes.length;
  const indexOf = useMemo(() => new Map(graph.nodes.map((node, index) => [node.id, index])), [graph]);
  const focus = useMemo(() => focusNeighbourhood(graph.edges, selectedId), [graph, selectedId]);

  const targets = useMemo(() => {
    const position = new Float32Array(count * 3);
    const scale = new Float32Array(count);
    const color = new Float32Array(count * 3);
    const paint = new Color();
    graph.nodes.forEach((node, index) => {
      position.set(positionOf(node, mode), index * 3);
      const size = node.kind === 'file' && lines.has(node.path) ? nodeSize(lines.get(node.path)) : node.size;
      const dimmed = (focus.size > 0 && !focus.has(node.id)) || (highlighted.size > 0 && !highlighted.has(node.id));
      const emphasis = node.id === selectedId ? 'selected' : dimmed ? 'muted' : highlighted.has(node.id) ? 'highlighted' : 'context';
      scale[index] = visible.has(node.id) ? spatialNodeScale(size, node.kind, emphasis) * (node.kind === 'directory' ? 2 : 1) : 0;
      paint.set(folderNodeInk(theme, familyByCluster[node.cluster], node.kind, node.status, emphasis === 'muted'));
      color.set([paint.r, paint.g, paint.b], index * 3);
    });
    return { position, scale, color };
  }, [graph, visible, focus, highlighted, selectedId, lines, count, mode, theme, familyByCluster]);

  const live = useRef({
    ids: [] as string[],
    position: new Float32Array(count * 3),
    scale: new Float32Array(count),
    color: new Float32Array(count * 3),
    edgeEpoch: 0,
    delays: new Float32Array(0),
    edgesSettled: false,
    ring: 0,
    /** Node under the cursor; read by the frame loop. */
    hover: undefined as number | undefined,
    /** Time after which unfinished easing snaps to its targets, so slow frames cannot keep the loop running. */
    deadline: 0,
    fly: undefined as undefined | { start: number; fromCamera: Vector3; toCamera: Vector3; fromTarget: Vector3; toTarget: Vector3 },
  });
  // A new graph keeps the animated state of nodes it shares with the old one, so the scene changes in place.
  useMemo(() => {
    const state = live.current;
    const before = new Map(state.ids.map((id, index) => [id, index]));
    const position = new Float32Array(count * 3);
    const scale = new Float32Array(count);
    const color = new Float32Array(count * 3);
    graph.nodes.forEach((node, index) => {
      const old = before.get(node.id);
      if (old === undefined) {
        position.set(positionOf(node, mode), index * 3);
        color.set(targets.color.subarray(index * 3, index * 3 + 3), index * 3);
      } else {
        position.set(state.position.subarray(old * 3, old * 3 + 3), index * 3);
        color.set(state.color.subarray(old * 3, old * 3 + 3), index * 3);
        scale[index] = state.scale[old];
      }
    });
    state.ids = graph.nodes.map((node) => node.id);
    state.position = position;
    state.scale = scale;
    state.color = color;
  }, [graph]); // eslint-disable-line react-hooks/exhaustive-deps
  const dummy = useMemo(() => new Object3D(), []);
  const paint = useMemo(() => new Color(), []);

  useEffect(() => {
    const instances = mesh.current;
    if (!instances) return;
    instances.boundingSphere = new Sphere(new Vector3(), graph3dLimits.flatRadius * 1.5);
    if (folderMesh.current) folderMesh.current.boundingSphere = instances.boundingSphere;
    invalidate();
  }, [graph, invalidate]);

  useEffect(() => {
    live.current.deadline = performance.now() / 1000 + easeSeconds;
    invalidate();
  }, [targets, reducedMotion, invalidate]);

  // Every edge is one segment of a single geometry, so all of them draw in one call.
  const edgeEnds = useMemo(() => edges.map((edge) => [indexOf.get(edge.from) ?? -1, indexOf.get(edge.to) ?? -1] as const), [edges, indexOf]);
  const hoverLinks = useMemo(() => new MapHoverLinks(edges, edgeEnds), [edges, edgeEnds]);
  const hoverEdgeInk = useMemo(() => ({
    parent: new Color(spatial.edgeSelected.parent).toArray(),
    impact: new Color(spatial.edgeSelected.impact).toArray(),
  }), [spatial]);
  const hoverBackdrop = useMemo(() => new Color(spatial.background), [spatial]);
  const edgeGeometry = useMemo(() => {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(edges.length * 6), 3).setUsage(DynamicDrawUsage));
    geometry.setAttribute('color', new BufferAttribute(new Float32Array(edges.length * 6), 3));
    return geometry;
  }, [edges]);
  useEffect(() => () => edgeGeometry.dispose(), [edgeGeometry]);
  const planeStrokes = useMemo(() => mode === '2d' && edges.length
    ? createPlaneStrokes(edgeGeometry, edges, edgeEnds) : undefined, [mode, edges, edgeEnds, edgeGeometry]);
  useEffect(() => () => planeStrokes?.dispose(), [planeStrokes]);

  // Only the colours are rewritten when the focus or the highlight changes.
  useEffect(() => {
    const colour = edgeGeometry.getAttribute('color') as BufferAttribute;
    const target = colour.array as Float32Array, paint = new Color();
    edges.forEach((edge, i) => {
      const incident = selectedId === edge.from || selectedId === edge.to;
      const muted = (focus.size > 0 && !(focus.has(edge.from) && focus.has(edge.to))) ||
        (highlighted.size > 0 && !highlighted.has(edge.from) && !highlighted.has(edge.to));
      paint.set(spatialEdgeColor(spatial, edge.kind, incident ? 'selected' : muted ? 'muted' : 'context'));
      paint.toArray(target, i * 6); paint.toArray(target, i * 6 + 3);
    });
    hoverLinks.setBase(colour.array as Float32Array);
    colour.needsUpdate = true;
    invalidate();
  }, [edgeGeometry, edges, focus, highlighted, invalidate, selectedId, spatial, hoverLinks]);

  // Edges grow again, nearest to the focused node first, when the focus or the edge set changes.
  useEffect(() => {
    const origin = selectedId ?? graph.nodes.find((node) => node.status !== 'other')?.id;
    const distance = origin ? bfsDistances(edges, origin) : new Map<string, number>();
    live.current.delays = Float32Array.from(edges, (edge) => Math.min(distance.get(edge.from) ?? 8, distance.get(edge.to) ?? 8) * growStagger);
    live.current.edgeEpoch = performance.now() / 1000;
    live.current.edgesSettled = false;
    invalidate();
  }, [edges, edgeGeometry, selectedId, graph, showEdges, invalidate]);

  // Stable borders for the atlas, rings for the original flat view. Never
  // leave labels or regions of hidden folders floating in the focused view.
  const shownClusters = useMemo(() => {
    const visibleGroups = new Set(graph.nodes.filter(n => visible.has(n.id)).map(n => n.cluster));
    return graph.clusters.filter((_, index) => visibleGroups.has(index));
  }, [graph, visible]);
  const namedClusters = useMemo(() => {
    if (refined) return [];
    const area = (c: Graph3d['clusters'][number]) => c.bounds ? (c.bounds.right - c.bounds.left) * (c.bounds.top - c.bounds.bottom) : c.ring.radius ** 2;
    return [...shownClusters].sort((a,b) =>
      area(b) - area(a) || a.name.localeCompare(b.name)).slice(0, 8);
  }, [shownClusters, refined]);
  const folderLabelAnchors = useMemo(() => namedClusters.map(cluster => {
    const b = cluster.bounds;
    if (!b) return mode === '2d'
      ? [cluster.ring.center[0], cluster.ring.center[1] + cluster.ring.radius + 1.5, 0] as const
      : cluster.center;
    return mode === '2d' ? [cluster.ring.center[0], b.top, 0] as const : [cluster.center[0], 0.8, -b.top] as const;
  }), [namedClusters, mode]);
  const folderLabels = useRef(new Map<string, HTMLSpanElement>());
  const labelBarriers = useRef<ScreenRect[]>([]);

  const ringGeometry = useMemo(() => {
    const shown = shownClusters.filter(c => !!c.bounds || c.name !== '');
    const positions: number[] = [], colours: number[] = [];
    const paint = new Color();
    for (const cluster of shown) {
      paint.set(folderInk(theme, familyByName.get(cluster.name)).folder);
      const b = cluster.bounds;
      const corners = b && [[b.left,b.top],[b.right,b.top],[b.right,b.bottom],[b.left,b.bottom]];
      const count = corners ? 4 : ringSegments;
      for (let step = 0; step < count; step++) {
        for (const turn of [step, step + 1]) {
          if (corners) {
            const [x,y] = corners[turn % 4];
            positions.push(...(mode === '2d' ? [x,y,-0.1] : [x,-0.25,-y]));
          } else {
            const angle = (turn / count) * Math.PI * 2;
            positions.push(cluster.ring.center[0] + Math.cos(angle) * cluster.ring.radius, cluster.ring.center[1] + Math.sin(angle) * cluster.ring.radius, 0);
          }
          colours.push(paint.r,paint.g,paint.b);
        }
      }
    }
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
    geometry.setAttribute('color', new BufferAttribute(new Float32Array(colours), 3));
    return geometry;
  }, [shownClusters, mode, theme, familyByName]);
  useEffect(() => () => ringGeometry.dispose(), [ringGeometry]);

  // The camera flies to frame the selected node and its neighbours, or the highlighted files, or the whole graph.
  // Changing between the plane and space frames the same selection again from the new side.
  const framed = useRef<string | undefined>(undefined);
  const framedMode = useRef(mode);
  const framedLayout = useRef(graph.layout);
  const framedReset = useRef(resetFrameToken);
  const framedCount = useRef(0);
  // Compare zoom to the fitted overview without ever steering the camera for labels.
  const labelOverviewDistance = useMemo(() => ({
    current: fallbackLabelOverview(graph, mode, viewport.width, viewport.height),
  }), [graph, mode, viewport.width, viewport.height]);
  const framedPlane = useRef('');
  const plane = mode === '2d';
  useEffect(() => {
    const orbit = controls as unknown as OrbitControlsImpl | null;
    if (!orbit) return;
    // Hiding a status in a spatial map is a visibility change, not a new point of view.
    const sceneCount = refined ? graph.nodes.length : undefined;
    const key = JSON.stringify([frameKey, selectedId, mode, graph.layout, focusFrameKey, resetFrameToken, sceneCount]);
    // Refit an untouched 2D overview when the dock is resized or late tree
    // samples arrive. Do not take the camera away from somebody who has panned.
    const planeSize = plane ? [Math.round(viewport.width), Math.round(viewport.height), graph.nodes.length].join(':') : '';
    const planeChanged = framedPlane.current !== planeSize;
    framedPlane.current = planeSize;
    if (framed.current === key && !(plane && planeChanged && !userOrbited.current)) return;
    const first = framed.current === undefined;
    const modeChanged = framedMode.current !== mode || framedLayout.current !== graph.layout;
    const explicitReset = framedReset.current !== resetFrameToken;
    if (plane && (modeChanged || explicitReset)) userOrbited.current = false;
    // A status filter must not undo a user’s orbit. Only new graph inventory may pick a better opening.
    const dataArrived = graph.nodes.length > framedCount.current && !userOrbited.current;
    framedCount.current = graph.nodes.length;
    framedLayout.current = graph.layout;
    framedReset.current = resetFrameToken;
    framed.current = key;
    framedMode.current = mode;
    const ids = selectedId && visible.has(selectedId) ? focus
      : plane || refined || focusFrameKey ? visible : highlighted.size ? highlighted : visible;
    const members = [...ids].map((id) => graph.nodes[indexOf.get(id) ?? -1]).filter((node) => node && visible.has(node.id));
    if (!members.length) return;
    const points=members.map(n=>positionOf(n,mode));
    const { center, distance } = frameDistance(points);
    const offset = camera.position.clone().sub(orbit.target);
    if (mode === '2d') offset.set(...planeView);
    else if (first || modeChanged || (explicitReset && (!refined || !selectedId)) || offset.lengthSq() < 1e-6) offset.set(...(graph.layout === 'folders' ? atlasView : spaceView));
    const toTarget = new Vector3(...center);
    // The framing helper assumes a square viewport; the short horizontal
    // field of view also matters on a narrow portrait canvas.
    const fit = Math.min(1, Math.max(0.1, (camera as PerspectiveCamera).aspect));
    const view=offset.normalize();
    let reach=distance/fit;
    if (plane) {
      const fit = fitMapPlane(points, selectedId || scopedFolder || !showClusters ? [] : shownClusters,
        viewport.width, viewport.height, (camera as PerspectiveCamera).fov);
      toTarget.set(...fit.center);
      reach = fit.distance;
    } else if (refined) {
      const cam = camera as PerspectiveCamera;
      if (!selectedId && (first || modeChanged || explicitReset || dataArrived)) {
        view.set(...chooseRefinedOverviewRay(points, spaceView, cam.fov, cam.aspect)).normalize();
      }
      const ray: Vec3 = [view.x, view.y, view.z];
      const framedNodes = refinedFrame(points, ray, cam.fov, cam.aspect);
      toTarget.set(...framedNodes.center);
      // A one-file neighbourhood should stay a neighbourhood, not become a giant sphere.
      reach = selectedId ? refinedFocusDistance(framedNodes.distance,
        refinedFrame(drawn.map(node => node.position), ray, cam.fov, cam.aspect).distance) : framedNodes.distance;
    }
    const distanceToTarget = Math.min(395, reach);
    if (!selectedId && !scopedFolder) labelOverviewDistance.current = distanceToTarget;
    const toCamera = toTarget.clone().add(view.multiplyScalar(distanceToTarget));
    if (reducedMotion) {
      camera.position.copy(toCamera);
      orbit.target.copy(toTarget);
      orbit.update();
    } else {
      live.current.fly = {
        start: performance.now() / 1000,
        fromCamera: camera.position.clone(),
        toCamera,
        fromTarget: orbit.target.clone(),
        toTarget,
      };
    }
    invalidate();
    // The camera only moves when the selection, the highlighted set or the layout changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, frameKey, mode, controls, graph.layout, focusFrameKey, resetFrameToken, refined, plane, drawn.length, viewport.width, viewport.height]);

  const project = useMemo(() => new Vector3(), []);
  const unitOf = (box: DOMRect) => box.height / (2 * Math.tan(((camera as PerspectiveCamera).fov * Math.PI) / 360));
  /** Use the positions actually drawn, and include real folder glyphs as well as files. */
  const screenNodes = (box: DOMRect): ScreenNode[] => {
    const state = live.current;
    const unit = unitOf(box);
    const found: ScreenNode[] = [];
    graph.nodes.forEach((node, index) => {
      if (!visible.has(node.id) || state.scale[index] < 0.05) return;
      project.set(state.position[index * 3], state.position[index * 3 + 1], state.position[index * 3 + 2]);
      const depth = camera.position.distanceTo(project);
      project.project(camera);
      if (project.z < -1 || project.z >= 1) return;
      found.push({
        index,
        x: ((project.x + 1) / 2) * box.width,
        y: ((1 - project.y) / 2) * box.height,
        // A hovered glyph can grow past its original pick circle at close zoom.
        // Only extend the active target; a fading former target must not steal hits.
        radius: (state.scale[index] * (index === state.hover
          ? 1 + (hoverScale - 1) * hoverMotion.weight(index) : 1) * unit) / depth,
        depth,
      });
    });
    return found;
  };

  /** Puts the hover ring on the hovered node and its name beside it with a leader line. */
  const placeHover = () => {
    const state = live.current;
    const index = state.hover;
    const label = hoverLabel.current;
    const marker = ring.current;
    if (index === undefined || !graph.nodes[index]) {
      if (marker) marker.visible = false;
      if (label && !label.hidden) label.hidden = true;
      return;
    }
    // The tooltip leader uses the settled radius. Its position does not creep
    // or flip sides during the short glyph transition.
    const radius = Math.max(state.scale[index] * hoverScale, 0.0001);
    const strength = hoverMotion.weight(index);
    project.set(state.position[index * 3], state.position[index * 3 + 1], state.position[index * 3 + 2]);
    if (marker) {
      // A selected item already has its persistent outline. Don't draw a
      // second near-concentric ring over that semantic cue.
      marker.visible = graph.nodes[index].id !== selectedId;
      if (hoverMaterial.current) hoverMaterial.current.opacity = .38 + .50 * strength;
      marker.position.copy(project);
      marker.quaternion.copy(camera.quaternion);
      marker.scale.setScalar(radius * (1.15 + .15 * strength));
    }
    if (!label) return;
    const box = gl.domElement.getBoundingClientRect();
    const depth = camera.position.distanceTo(project);
    project.project(camera);
    const node = { x: ((project.x + 1) / 2) * box.width, y: ((1 - project.y) / 2) * box.height, radius: (radius * 1.3 * unitOf(box)) / depth };
    if (project.z < -1 || project.z > 1 || node.x < 0 || node.x > box.width || node.y < 0 || node.y > box.height) {
      label.hidden = true;
      return;
    }
    const card = label.querySelector<HTMLElement>('.map-hover-card')!;
    const entry = graph.nodes[index];
    const copy = mapHoverText(entry, folderCounts);
    if (label.dataset.node !== entry.path || label.dataset.detail !== copy.detail) {
      card.querySelector('.map3d-hover-name')!.textContent = copy.name;
      card.querySelector('.map-hover-detail')!.textContent = copy.detail;
      card.querySelector('.map-hover-path')!.textContent = copy.path;
      label.dataset.node = entry.path;
      label.dataset.kind = entry.kind;
      label.dataset.detail = copy.detail;
    }
    label.hidden = false;
    const cardSize = {width:card.offsetWidth, height:card.offsetHeight}, area = {width:box.width, height:box.height};
    // Folder landmarks and zoom captions stay anchored, including the text
    // under the pointer. Only the temporary card may move out of their way.
    const occupied = [...labelBarriers.current];
    if (labelLayer.current) {
      for (const el of labelLayer.current.querySelectorAll<HTMLElement>('.map-refined-label, [data-folder-caption]')) {
        if (el.style.visibility === 'hidden') continue;
        const r = el.getBoundingClientRect();
        if (r.width && r.height) occupied.push({left:r.left-box.left,top:r.top-box.top,right:r.right-box.left,bottom:r.bottom-box.top});
      }
    }
    const placed = placeMapTooltip(node, cardSize, area, occupied);
    card.style.transform = `translate(${placed.left}px, ${placed.top}px)`;
    const line = label.querySelector('line')!;
    line.setAttribute('x1', String(placed.line.x1));
    line.setAttribute('y1', String(placed.line.y1));
    line.setAttribute('x2', String(placed.line.x2));
    line.setAttribute('y2', String(placed.line.y2));
    label.dataset.nodeX = String(Math.round(box.left + node.x));
    label.dataset.nodeY = String(Math.round(box.top + node.y));
  };

  useFrame((_, delta) => {
    const instances = mesh.current;
    if (!instances) return;
    const state = live.current;
    const now = performance.now() / 1000;
    const mix = reducedMotion || now > state.deadline ? 1 : 1 - Math.exp(-easeSpeed * Math.min(delta, 0.25));
    const hoverMoving = hoverMotion.update(state.hover, now * 1000, reducedMotion);
    {
      const color = edgeGeometry.getAttribute('color') as BufferAttribute;
      if (hoverLinks.update(color.array as Float32Array, hoverMotion, showEdges, hoverEdgeInk)) color.needsUpdate = true;
    }
    let moving = hoverMoving;
    let nodesChanged = false;
    const approach = (current: Float32Array, target: Float32Array, index: number) => {
      const before = current[index];
      const next = before + (target[index] - before) * mix;
      current[index] = Math.abs(target[index] - next) < settled ? target[index] : next;
      if (current[index] !== before) nodesChanged = true;
      if (current[index] !== target[index]) moving = true;
    };
    for (let index = 0; index < count; index += 1) {
      for (let axis = 0; axis < 3; axis += 1) {
        approach(state.position, targets.position, index * 3 + axis);
        approach(state.color, targets.color, index * 3 + axis);
      }
      approach(state.scale, targets.scale, index);
      dummy.position.set(state.position[index * 3], state.position[index * 3 + 1], state.position[index * 3 + 2]);
      const hoverWeight = hoverMotion.weight(index);
      dummy.scale.setScalar(Math.max(state.scale[index] * (1 + (hoverScale - 1) * hoverWeight), 0.0001));
      const slot = batches.slot[index], directory = slot < 0;
      const target = directory ? folderMesh.current : instances;
      if (!target) continue;
      // Face the camera, even low on the horizon: a diamond stays a diamond.
      if (directory) dummy.quaternion.copy(camera.quaternion); else dummy.quaternion.identity();
      dummy.updateMatrix();
      const instance = directory ? ~slot : slot;
      target.setMatrixAt(instance, dummy.matrix);
      paint.setRGB(state.color[index * 3], state.color[index * 3 + 1], state.color[index * 3 + 2]);
      // Only quiet unrelated context, never status marks or a pinned neighbourhood.
      // A missing edge, a hidden layer or an empty atlas floor adds no inference.
      const entry = graph.nodes[index];
      if (entry.status === 'other' && entry.id !== selectedId && !focus.has(entry.id) && !highlighted.has(entry.id)) {
        const fade = hoverLinks.contextFade(index);
        if (fade > 0) paint.lerp(hoverBackdrop, fade * (theme === 'dark' ? .16 : .055));
      }
      // Retain the file's underlying hue on both themes.
      if (theme === 'dark' && hoverWeight > 0) paint.lerp(hoverGlint, .10 * hoverWeight);
      target.setColorAt(instance, paint);
    }
    instances.instanceMatrix.needsUpdate = true;
    if (instances.instanceColor) instances.instanceColor.needsUpdate = true;
    if (folderMesh.current) {
      folderMesh.current.instanceMatrix.needsUpdate = true;
      if (folderMesh.current.instanceColor) folderMesh.current.instanceColor.needsUpdate = true;
    }

    // The edge positions are rewritten only while a node moves or an edge grows.
    if (showEdges && edges.length && (nodesChanged || !state.edgesSettled)) {
      let growing = false;
      const attribute = edgeGeometry.getAttribute('position') as BufferAttribute;
      writeEdgePositions(attribute.array as Float32Array, edgeEnds, state.position, (edge) => {
        const progress = reducedMotion ? 1 : Math.min(1, Math.max(0, (now - state.edgeEpoch - (state.delays[edge] ?? 0)) / growSeconds));
        if (progress < 1) growing = true;
        return progress;
      });
      attribute.needsUpdate = true;
      state.edgesSettled = !growing;
      if (growing) moving = true;
    }

    // The cluster rings fade in on the plane and out in space.
    const wanted = (mode === '2d' || graph.layout === 'folders') && showClusters ? 1 : 0;
    state.ring = reducedMotion || Math.abs(wanted - state.ring) < 0.01 ? wanted : state.ring + (wanted - state.ring) * Math.min(1, mix * 1.5);
    if (state.ring !== wanted) moving = true;
    if (ringMaterial.current) ringMaterial.current.opacity = state.ring * (graph.layout === 'folders' ? 0.4 : 0.6);
    if (clusterRings.current) clusterRings.current.visible = state.ring > 0.01;

    const fly = state.fly;
    const orbit = controls as unknown as OrbitControlsImpl | null;
    if (fly && orbit) {
      const t = Math.min(1, (now - fly.start) / flySeconds);
      const eased = t * t * (3 - 2 * t);
      camera.position.lerpVectors(fly.fromCamera, fly.toCamera, eased);
      orbit.target.lerpVectors(fly.fromTarget, fly.toTarget, eased);
      orbit.update();
      if (t < 1) moving = true;
      else state.fly = undefined;
    }
    if (showClusters && namedClusters.length) {
      camera.updateMatrixWorld();
      const labels = namedClusters.map(c => folderLabels.current.get(c.name));
      const boxes = labels.map((label, i) => {
        project.set(...folderLabelAnchors[i]).project(camera);
        return { x: (1 + project.x) * viewport.width / 2, y: (1 - project.y) * viewport.height / 2,
          width: project.z >= -1 && project.z <= 1 ? label?.offsetWidth ?? 0 : 0, height: label?.offsetHeight ?? 0 };
      });
      const placements = placeAtlasFolderLabels(boxes, viewport.width, viewport.height, labelBarriers.current,
        i => { const slot = labels[i]?.dataset.slot; return slot === undefined ? undefined : Number(slot); });
      labels.forEach((label, i) => {
        if (!label) return;
        const placement = placements[i];
        const visibility = placement ? 'visible' : 'hidden';
        if (placement) {
          const offset = `translate(${placement.dx}px, ${placement.dy}px)`;
          if (label.style.transform !== offset) label.style.transform = offset;
          if (label.dataset.slot !== String(placement.slot)) label.dataset.slot = String(placement.slot);
        }
        if (label.style.visibility !== visibility) label.style.visibility = visibility;
      });
    }
    const sel=selectedId ? indexOf.get(selectedId) : undefined;
    if(selectedRing.current) {
      selectedRing.current.visible = sel !== undefined && visible.has(selectedId!);
      if(sel!==undefined) {
        selectedRing.current.position.fromArray(state.position,3*sel);
        selectedRing.current.quaternion.copy(camera.quaternion);
        selectedRing.current.scale.setScalar(Math.max(.2, state.scale[sel]) * 1.55);
      }
    }
    planeStrokes?.sync(viewport.width, viewport.height, state.scale, nodesChanged);
    placeHover();
    if (moving) invalidate();
  });

  // Hover only follows an intentional pointer sample on the currently displayed scene.
  useEffect(() => {
    const element = gl.domElement;
    let down: { x: number; y: number; index?: number; dragged: boolean } | undefined;
    let pointerHover = false;
    const cursor = (event: MouseEvent) => {
      const box = element.getBoundingClientRect();
      return { x: event.clientX - box.left, y: event.clientY - box.top, box };
    };
    const markerPicker = new RenderedMarkerPicker();
    const textRange = document.createRange();
    const pick = (at: ReturnType<typeof cursor>, nodes: ScreenNode[], touch = false) => {
      const x=at.x+at.box.left, y=at.y+at.box.top;
      // Only text still drawn at this point can be activated. No cached
      // footprint after a pan, a hidden caption, or an ellipsized path.
      if (labelLayer.current) {
        for (const el of labelLayer.current.querySelectorAll<HTMLElement>('.map-refined-label[data-path], [data-folder-caption]')) {
          const path=el.dataset.folderCaption ?? el.dataset.path;
          if (!path || el.hidden || el.style.visibility==='hidden') continue;
          const box=el.getBoundingClientRect();
          if (!captionContains(x,y,box,box)) continue;
          const drawn = el.checkVisibility ? el.checkVisibility({visibilityProperty:true,opacityProperty:true})
            : getComputedStyle(el).visibility === 'visible';
          if (!drawn) continue;
          const index=indexOf.get(el.dataset.nodeId ?? directoryId(path));
          if (index===undefined || !visible.has(graph.nodes[index].id)) continue;
          textRange.selectNodeContents(el);
          if (captionContains(x,y,box,textRange.getBoundingClientRect())) return index;
        }
      }
      const exact = markerPicker.at(at, camera as PerspectiveCamera, [
        {mesh:mesh.current,nodes:batches.fileIds}, {mesh:folderMesh.current,nodes:batches.folderIds}
      ], i=>visible.has(graph.nodes[i].id) && live.current.scale[i]>0);
      // Deliberate taps get a larger fallback. Mouse hover never does.
      return exact ?? (touch ? pickNode(at,nodes,14) : undefined);
    };
    const hover = (next: number | undefined) => {
      if (live.current.hover === next) return;
      live.current.hover = next;
      setHovered(next);
      invalidate();
    };
    const samples = createPointerSamples<PointerEvent>(requestAnimationFrame, cancelAnimationFrame, event => {
      const at = cursor(event);
      const index = pick(at, []);
      pointerHover = index !== undefined;
      hover(index);
    });
    const clearHover = () => {
      samples.clear();
      pointerHover = false;
      hover(undefined);
    };
    const onMove = (event: PointerEvent) => {
      if (event.buttons || event.pointerType === 'touch') {
        if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5) down.dragged = true;
        clearHover();
        return;
      }
      samples.move(event);
    };
    // The camera can outlive its gesture (damping, focus or reset). Never
    // replay a historical screen coordinate against a different projection.
    const onCameraChange = () => {
      samples.clear();
      if (pointerHover) clearHover();
    };
    const onLeave = clearHover;
    const onDown = (event: PointerEvent) => {
      const at = cursor(event), touch = event.pointerType === 'touch';
      const index = pick(at, touch ? screenNodes(at.box) : [], touch);
      down = { x: event.clientX, y: event.clientY, index, dragged: false };
      clearHover();
    };
    const onClick = (event: MouseEvent) => {
      const pressed = down;
      down = undefined;
      if (pressed && (pressed.dragged || Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > 5)) return onLeave();
      const at = cursor(event);
      const touch = (event as PointerEvent).pointerType === 'touch';
      const index = pressed ? pressed.index : pick(at, touch ? screenNodes(at.box) : [], touch);
      if (index !== undefined) {
        onLeave();
        onSelect(graph.nodes[index].path);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || live.current.hover === undefined) return;
      if (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"], dialog, [popover]')) return;
      // Dismiss the tooltip before the global Escape shortcut leaves this PR.
      event.preventDefault();
      onLeave();
    };
    const cancelDrag = () => { down=undefined; onLeave(); };
    const orbit = controls as unknown as {
      addEventListener(type: 'change', callback: () => void): void;
      removeEventListener(type: 'change', callback: () => void): void;
    } | null;
    orbit?.addEventListener('change', onCameraChange);
    element.addEventListener('pointercancel', cancelDrag);
    element.addEventListener('wheel', onLeave, { passive: true });
    document.addEventListener('keydown', onKey);
    element.addEventListener('pointermove', onMove);
    element.addEventListener('pointerleave', onLeave);
    element.addEventListener('pointerdown', onDown);
    element.addEventListener('click', onClick);
    return () => {
      samples.clear();
      orbit?.removeEventListener('change', onCameraChange);
      element.removeEventListener('pointercancel', cancelDrag);
      element.removeEventListener('wheel', onLeave);
      document.removeEventListener('keydown', onKey);
      element.removeEventListener('pointermove', onMove);
      element.removeEventListener('pointerleave', onLeave);
      element.removeEventListener('pointerdown', onDown);
      element.removeEventListener('click', onClick);
    };
    // The handlers read the live scene state, so they only change with the graph.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, visible, camera, controls, gl, onSelect, mode, showClusters, shownClusters, indexOf, labelLayer, invalidate]);

  // A chip in the chat rings its file on the map like a hover does.
  useEffect(() => {
    const index = citedId ? graph.nodes.findIndex((node) => node.id === citedId) : -1;
    const next = index >= 0 && visible.has(citedId!) ? index : undefined;
    if (live.current.hover === next) return;
    live.current.hover = next;
    setHovered(next);
    invalidate();
  }, [citedId, graph, visible, invalidate]);

  // The cursor is a pointer only over a node.
  useEffect(() => {
    gl.domElement.style.cursor = hovered === undefined ? '' : 'pointer';
  }, [hovered, gl]);

  const selected = selectedId ? indexOf.get(selectedId) : undefined;

  return (
    <>
      <instancedMesh ref={mesh} key={`files:${batches.files}`} args={[undefined, undefined, batches.files]} raycast={() => null}>
        <sphereGeometry args={[1, 14, 10]} />
        <meshBasicMaterial toneMapped={false} />
      </instancedMesh>
      {batches.folders > 0 && <instancedMesh ref={folderMesh} key={`folders:${batches.folders}`} args={[undefined, undefined, batches.folders]} raycast={() => null}>
        <octahedronGeometry args={[1, 0]} /><meshBasicMaterial toneMapped={false} />
      </instancedMesh>}

      <mesh ref={ring} visible={false} renderOrder={5} raycast={() => null}>
        <ringGeometry args={[0.92, 1, 40]} />
        <meshBasicMaterial ref={hoverMaterial} color={spatial.selected} transparent opacity={0.95} depthTest={false} depthWrite={false} toneMapped={false} />
      </mesh>

      <mesh ref={selectedRing} visible={false} renderOrder={4} raycast={()=>null}>
        <ringGeometry args={[.91,1,36]}/><meshBasicMaterial color={spatial.selected} toneMapped={false} depthTest={false}/>
      </mesh>
      <MapRefinedLabels nodes={drawn} selectedId={selectedId} prioritizeChanges={prioritizeChanges}
        mode={mode} externalLandmarks={!refined} overviewDistance={labelOverviewDistance} barriers={labelBarriers}
        selectedWorldRadius={selected === undefined ? 0 : targets.scale[selected]} selectedRingFactor={1.55}
        showLabels={showLabels} showClusters={showClusters} portal={labelLayer} landmarkInks={landmarkInks} labelColor={spatial.label} selectedColor={spatial.selected}/>
      {planeStrokes ? <primitive object={planeStrokes.mesh} visible={showEdges} /> : edges.length > 0 && (
        <lineSegments geometry={edgeGeometry} visible={showEdges} frustumCulled={false} raycast={() => null}>
          <lineBasicMaterial vertexColors toneMapped={false} />
        </lineSegments>
      )}

      <lineSegments ref={clusterRings} geometry={ringGeometry} visible={false} frustumCulled={false} raycast={() => null}>
        <lineBasicMaterial ref={ringMaterial} vertexColors transparent opacity={0} depthWrite={false} />
      </lineSegments>

      {showClusters &&
        namedClusters.map((cluster, i) => (
          <Html
            key={`cluster:${cluster.name}`}
            position={[...folderLabelAnchors[i]]}
            center
            portal={labelLayer}
            className="map3d-label map3d-cluster"
            style={{ color: folderInk(theme, familyByName.get(cluster.name)).label }}
          >
            <span data-folder-caption={cluster.name} ref={el => {
              if (el) folderLabels.current.set(cluster.name, el);
              else folderLabels.current.delete(cluster.name);
            }} style={{ display: 'inline-block' }}>{cluster.label}</span>
          </Html>
        ))}

    </>
  );
}

/** Count only frames drawn by the demand-driven renderer. */
function CountDrawnFrames() {
  const frames=useRef(0);
  useFrame(({gl,scene,camera})=>{gl.render(scene,camera);gl.domElement.dataset.frames=String(++frames.current);},1);
  return null;
}
