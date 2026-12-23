import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Canvas, useFrame, useThree, type ThreeEvent } from '@react-three/fiber';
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
  Vector2,
  Vector3,
  type InstancedMesh,
  type LineBasicMaterial,
  type LineSegments,
  type Mesh,
  type PerspectiveCamera,
} from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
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
  statusColor,
  type Graph3d,
  type Graph3dEdge,
} from '../graph-3d.ts';
import { writeEdgeColors, writeEdgePositions } from '../edge-lines.ts';
import { labelPlacement, nearestNodes, pickNode, type ScreenNode } from '../node-pick.ts';

export type MapMode = '2d' | '3d';

export interface Map3dCanvasProps {
  graph: Graph3d;
  visible: ReadonlySet<string>;
  edges: readonly Graph3dEdge[];
  /** Files that carry a change or an impact; everything else dims while any exist. */
  highlighted: ReadonlySet<string>;
  /** Changes when the highlighted set changes, so the camera frames it again. */
  frameKey: string;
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
const dimFactor = 0.3;
interface OrbitControlsImpl {
  target: Vector3;
  update: () => void;
}
/** The scene is dark in both themes, so the glow stays visible. */
const sceneBackground = '#0a0a0a';
const hoverScale = 1.25;
const ringSegments = 72;
const orbitMouse = { LEFT: MOUSE.ROTATE, MIDDLE: MOUSE.DOLLY, RIGHT: MOUSE.PAN };
const flatMouse = { LEFT: MOUSE.PAN, MIDDLE: MOUSE.DOLLY, RIGHT: MOUSE.PAN };
const orbitTouch = { ONE: TOUCH.ROTATE, TWO: TOUCH.DOLLY_PAN };
const flatTouch = { ONE: TOUCH.PAN, TWO: TOUCH.DOLLY_PAN };
const spaceView: Vec3 = [0.35, 0.25, 0.9];
const planeView: Vec3 = [0, 0, 1];
const positionOf = (node: Graph3d['nodes'][number], mode: MapMode): Vec3 => (mode === '2d' ? node.flat : node.position);

export default function Map3dCanvas(props: Map3dCanvasProps) {
  const radius = useMemo(() => boundingRadius(props.graph.nodes.map((node) => node.position)), [props.graph]);
  const position = useMemo(() => initialCameraPosition(radius), [radius]);
  const labelLayer = useRef<HTMLDivElement>(null as unknown as HTMLDivElement);
  const hoverLabel = useRef<HTMLDivElement>(null);
  const flat = props.mode === '2d';
  return (
    <>
    <div ref={labelLayer} className="map3d-labels" />
    <div ref={hoverLabel} className="map3d-hover" hidden role="presentation">
      <svg className="map3d-hover-leader" aria-hidden="true">
        <line />
      </svg>
      <span className="map3d-hover-name" />
    </div>
    <Canvas
      frameloop="demand"
      dpr={[1, 1.5]}
      camera={{ position: [...position], fov: cameraFov, near: 0.1, far: 1000 }}
      gl={{ antialias: true, alpha: true }}
      aria-label="Repository files as a 3D graph"
      onCreated={props.onReady}
    >
      <color attach="background" args={[sceneBackground]} />
      <ambientLight intensity={1.2} />
      <directionalLight position={[20, 30, 20]} intensity={2} />
      <Scene {...props} labelLayer={labelLayer} hoverLabel={hoverLabel} />
      <OrbitControls
        makeDefault
        enableDamping
        dampingFactor={0.1}
        maxDistance={400}
        enableRotate={!flat}
        mouseButtons={flat ? flatMouse : orbitMouse}
        touches={flat ? flatTouch : orbitTouch}
      />
      <Bloom />
    </Canvas>
    </>
  );
}

function Scene({ labelLayer, hoverLabel, graph, visible, edges, highlighted, frameKey, selectedId, citedId, lines, showLabels, showEdges, showClusters, mode, reducedMotion, onSelect }: Map3dCanvasProps & { labelLayer: RefObject<HTMLElement>; hoverLabel: RefObject<HTMLDivElement | null> }) {
  const { invalidate, camera, gl, controls } = useThree();
  const mesh = useRef<InstancedMesh>(null);
  const ring = useRef<Mesh>(null);
  const clusterRings = useRef<LineSegments>(null);
  const ringMaterial = useRef<LineBasicMaterial>(null);
  const [hovered, setHovered] = useState<number>();
  const [nearest, setNearest] = useState<number[]>([]);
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
      scale[index] = visible.has(node.id) ? size * (node.id === selectedId ? 1.5 : dimmed ? 0.6 : highlighted.has(node.id) ? 1.6 : 1) : 0;
      paint.set(node.kind === 'directory' ? graph.clusters[node.cluster].color : statusColor(node.status));
      if (dimmed) paint.multiplyScalar(dimFactor);
      color.set([paint.r, paint.g, paint.b], index * 3);
    });
    return { position, scale, color };
  }, [graph, visible, focus, highlighted, selectedId, lines, count, mode]);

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
    invalidate();
  }, [graph, invalidate]);

  useEffect(() => {
    live.current.deadline = performance.now() / 1000 + easeSeconds;
    invalidate();
  }, [targets, reducedMotion, invalidate]);

  // Every edge is one segment of a single geometry, so all of them draw in one call.
  const edgeEnds = useMemo(() => edges.map((edge) => [indexOf.get(edge.from) ?? -1, indexOf.get(edge.to) ?? -1] as const), [edges, indexOf]);
  const edgeGeometry = useMemo(() => {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(edges.length * 6), 3).setUsage(DynamicDrawUsage));
    geometry.setAttribute('color', new BufferAttribute(new Float32Array(edges.length * 6), 3));
    return geometry;
  }, [edges]);
  useEffect(() => () => edgeGeometry.dispose(), [edgeGeometry]);

  // Only the colours are rewritten when the focus or the highlight changes.
  useEffect(() => {
    const colour = edgeGeometry.getAttribute('color') as BufferAttribute;
    writeEdgeColors(colour.array as Float32Array, edges, (edge) => {
      return (focus.size === 0 || (focus.has(edge.from) && focus.has(edge.to))) && (highlighted.size === 0 || highlighted.has(edge.from) || highlighted.has(edge.to));
    });
    colour.needsUpdate = true;
    invalidate();
  }, [edgeGeometry, edges, focus, highlighted, invalidate]);

  // Edges grow again, nearest to the focused node first, when the focus or the edge set changes.
  useEffect(() => {
    const origin = selectedId ?? graph.nodes.find((node) => node.status !== 'other')?.id;
    const distance = origin ? bfsDistances(edges, origin) : new Map<string, number>();
    live.current.delays = Float32Array.from(edges, (edge) => Math.min(distance.get(edge.from) ?? 8, distance.get(edge.to) ?? 8) * growStagger);
    live.current.edgeEpoch = performance.now() / 1000;
    live.current.edgesSettled = false;
    invalidate();
  }, [edges, edgeGeometry, selectedId, graph, showEdges, invalidate]);

  // Rings around the clusters of the flat layout, one line object for all of them.
  const ringGeometry = useMemo(() => {
    const shown = graph.clusters.filter((cluster, index) => cluster.name !== '' && graph.nodes.some((node) => node.cluster === index && visible.has(node.id)));
    const positions = new Float32Array(shown.length * ringSegments * 6);
    const colours = new Float32Array(shown.length * ringSegments * 6);
    const paint = new Color();
    shown.forEach((cluster, index) => {
      paint.set(cluster.color);
      for (let step = 0; step < ringSegments; step += 1) {
        const at = (index * ringSegments + step) * 6;
        for (const [vertex, turn] of [step, step + 1].entries()) {
          const angle = (turn / ringSegments) * Math.PI * 2;
          positions.set([cluster.ring.center[0] + Math.cos(angle) * cluster.ring.radius, cluster.ring.center[1] + Math.sin(angle) * cluster.ring.radius, 0], at + vertex * 3);
          colours.set([paint.r, paint.g, paint.b], at + vertex * 3);
        }
      }
    });
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(positions, 3));
    geometry.setAttribute('color', new BufferAttribute(colours, 3));
    return geometry;
  }, [graph, visible]);
  useEffect(() => () => ringGeometry.dispose(), [ringGeometry]);

  // The camera flies to frame the selected node and its neighbours, or the highlighted files, or the whole graph.
  // Changing between the plane and space frames the same selection again from the new side.
  const framed = useRef<string | undefined>(undefined);
  const framedMode = useRef(mode);
  useEffect(() => {
    const orbit = controls as unknown as OrbitControlsImpl | null;
    if (!orbit) return;
    const key = `${frameKey}|${selectedId ?? ''}|${mode}`;
    if (framed.current === key) return;
    const first = framed.current === undefined;
    const modeChanged = framedMode.current !== mode;
    framed.current = key;
    framedMode.current = mode;
    if (first && !selectedId && !frameKey && mode === '3d') return;
    const ids = selectedId ? focus : highlighted.size ? highlighted : new Set(graph.nodes.map((node) => node.id));
    const members = [...ids].map((id) => graph.nodes[indexOf.get(id) ?? -1]).filter((node) => node && visible.has(node.id));
    if (!members.length) return;
    const { center, distance } = frameDistance(members.map((node) => positionOf(node, mode)));
    const offset = camera.position.clone().sub(orbit.target);
    if (mode === '2d') offset.set(...planeView);
    else if (modeChanged || offset.lengthSq() < 1e-6) offset.set(...spaceView);
    const toTarget = new Vector3(...center);
    const toCamera = toTarget.clone().add(offset.normalize().multiplyScalar(distance));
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
  }, [selectedId, frameKey, mode, controls]);

  const project = useMemo(() => new Vector3(), []);
  const unitOf = (box: DOMRect) => box.height / (2 * Math.tan(((camera as PerspectiveCamera).fov * Math.PI) / 360));
  /** Screen position and drawn radius of every visible file, from the positions currently drawn. */
  const screenNodes = (box: DOMRect): ScreenNode[] => {
    const state = live.current;
    const unit = unitOf(box);
    const found: ScreenNode[] = [];
    graph.nodes.forEach((node, index) => {
      if (node.kind !== 'file' || !visible.has(node.id) || state.scale[index] < 0.05) return;
      project.set(state.position[index * 3], state.position[index * 3 + 1], state.position[index * 3 + 2]);
      const depth = camera.position.distanceTo(project);
      project.project(camera);
      if (project.z >= 1) return;
      found.push({
        index,
        x: ((project.x + 1) / 2) * box.width,
        y: ((1 - project.y) / 2) * box.height,
        radius: (state.scale[index] * unit) / depth,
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
    const radius = Math.max(state.scale[index] * hoverScale, 0.0001);
    project.set(state.position[index * 3], state.position[index * 3 + 1], state.position[index * 3 + 2]);
    if (marker) {
      marker.visible = true;
      marker.position.copy(project);
      marker.quaternion.copy(camera.quaternion);
      marker.scale.setScalar(radius * 1.3);
    }
    if (!label) return;
    const box = gl.domElement.getBoundingClientRect();
    const depth = camera.position.distanceTo(project);
    project.project(camera);
    const node = { x: ((project.x + 1) / 2) * box.width, y: ((1 - project.y) / 2) * box.height, radius: (radius * 1.3 * unitOf(box)) / depth };
    const text = label.querySelector<HTMLElement>('.map3d-hover-name')!;
    const name = graph.nodes[index].label;
    if (text.textContent !== name) text.textContent = name;
    label.dataset.node = graph.nodes[index].path;
    label.hidden = false;
    const placed = labelPlacement(node, { width: text.offsetWidth, height: text.offsetHeight }, { width: box.width, height: box.height });
    text.style.transform = `translate(${placed.left}px, ${placed.top}px)`;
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
    let moving = false;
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
      dummy.scale.setScalar(Math.max(state.scale[index] * (index === state.hover ? hoverScale : 1), 0.0001));
      dummy.updateMatrix();
      instances.setMatrixAt(index, dummy.matrix);
      instances.setColorAt(index, paint.setRGB(state.color[index * 3], state.color[index * 3 + 1], state.color[index * 3 + 2]));
    }
    instances.instanceMatrix.needsUpdate = true;
    if (instances.instanceColor) instances.instanceColor.needsUpdate = true;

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
    const wanted = mode === '2d' && showClusters ? 1 : 0;
    state.ring = reducedMotion || Math.abs(wanted - state.ring) < 0.01 ? wanted : state.ring + (wanted - state.ring) * Math.min(1, mix * 1.5);
    if (state.ring !== wanted) moving = true;
    if (ringMaterial.current) ringMaterial.current.opacity = state.ring * 0.6;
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
    placeHover();
    if (moving) invalidate();
  });

  // The hovered node is the one nearest the cursor within its pick radius; up to three files nearest to the cursor get a dim label.
  useEffect(() => {
    const element = gl.domElement;
    let pending: PointerEvent | undefined;
    let frame = 0;
    let down: { x: number; y: number } | undefined;
    const cursor = (event: MouseEvent) => {
      const box = element.getBoundingClientRect();
      return { x: event.clientX - box.left, y: event.clientY - box.top, box };
    };
    const hover = (next: number | undefined) => {
      if (live.current.hover === next) return;
      live.current.hover = next;
      setHovered(next);
      invalidate();
    };
    const run = () => {
      frame = 0;
      const event = pending;
      pending = undefined;
      if (!event) return;
      const at = cursor(event);
      const nodes = screenNodes(at.box);
      hover(pickNode(at, nodes));
      const next = nearestNodes(at, nodes, 3, 160);
      setNearest((previous) => (previous.length === next.length && previous.every((value, index) => value === next[index]) ? previous : next));
    };
    const onMove = (event: PointerEvent) => {
      if (event.buttons) return hover(undefined);
      pending = event;
      frame ||= requestAnimationFrame(run);
    };
    const onLeave = () => {
      pending = undefined;
      hover(undefined);
      setNearest([]);
    };
    const onDown = (event: PointerEvent) => {
      down = { x: event.clientX, y: event.clientY };
      hover(undefined);
    };
    const onClick = (event: MouseEvent) => {
      const moved = down ? Math.hypot(event.clientX - down.x, event.clientY - down.y) : 0;
      down = undefined;
      if (moved > 5) return;
      const at = cursor(event);
      const index = pickNode(at, screenNodes(at.box));
      if (index !== undefined) onSelect(graph.nodes[index].path);
    };
    element.addEventListener('pointermove', onMove);
    element.addEventListener('pointerleave', onLeave);
    element.addEventListener('pointerdown', onDown);
    element.addEventListener('click', onClick);
    return () => {
      cancelAnimationFrame(frame);
      element.removeEventListener('pointermove', onMove);
      element.removeEventListener('pointerleave', onLeave);
      element.removeEventListener('pointerdown', onDown);
      element.removeEventListener('click', onClick);
    };
    // The handlers read the live scene state, so they only change with the graph.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, visible, camera, gl, onSelect]);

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

  // The hovered node has its own label with a leader line; the other labels stay out of its way and are dimmer.
  const labelled = new Set<number>();
  const selected = selectedId ? indexOf.get(selectedId) : undefined;
  if (showLabels && hovered === undefined) {
    nearest.forEach((index) => labelled.add(index));
    if (selected !== undefined) labelled.add(selected);
  }

  return (
    <>
      <instancedMesh ref={mesh} key={count} args={[undefined, undefined, count]} raycast={() => null}>
        <sphereGeometry args={[1, 14, 10]} />
        <meshStandardMaterial roughness={0.45} metalness={0.1} />
      </instancedMesh>

      <mesh ref={ring} visible={false} renderOrder={5} raycast={() => null}>
        <ringGeometry args={[0.92, 1, 40]} />
        <meshBasicMaterial color="#ffffff" transparent opacity={0.95} depthTest={false} toneMapped={false} />
      </mesh>

      {edges.length > 0 && (
        <lineSegments geometry={edgeGeometry} visible={showEdges} frustumCulled={false} raycast={() => null}>
          <lineBasicMaterial vertexColors toneMapped={false} />
        </lineSegments>
      )}

      <lineSegments ref={clusterRings} geometry={ringGeometry} visible={false} frustumCulled={false} raycast={() => null}>
        <lineBasicMaterial ref={ringMaterial} vertexColors transparent opacity={0} depthWrite={false} />
      </lineSegments>

      {showClusters &&
        graph.clusters.map((cluster) => (
          <Html
            key={`cluster:${cluster.name}`}
            position={mode === '2d' ? [cluster.ring.center[0], cluster.ring.center[1] + cluster.ring.radius + 1.5, 0] : [...cluster.center]}
            center
            portal={labelLayer}
            className="map3d-label map3d-cluster"
            style={{ color: cluster.labelColor }}
          >
            {cluster.label}
          </Html>
        ))}

      {[...labelled].map((index) => {
        const node = graph.nodes[index];
        return (
          <Html
            key={node.id}
            position={[...positionOf(node, mode)]}
            center
            portal={labelLayer}
            className={`map3d-label map3d-node-label ${index === selected ? 'is-selected' : 'is-near'}`}
            zIndexRange={[20, 10]}
          >
            {node.label}
          </Html>
        );
      })}
    </>
  );
}

/** A soft glow on the brightest nodes. The composer draws only when a frame is requested, so an idle scene stays idle. */
function Bloom() {
  const gl = useThree((state) => state.gl);
  const scene = useThree((state) => state.scene);
  const camera = useThree((state) => state.camera);
  const size = useThree((state) => state.size);
  const invalidate = useThree((state) => state.invalidate);
  const composer = useMemo(() => {
    const next = new EffectComposer(gl);
    next.addPass(new RenderPass(scene, camera));
    next.addPass(new UnrealBloomPass(new Vector2(256, 256), 0.5, 0.6, 0.8));
    next.addPass(new OutputPass());
    return next;
  }, [gl, scene, camera]);
  useEffect(() => {
    composer.setPixelRatio(gl.getPixelRatio());
    composer.setSize(size.width, size.height);
    invalidate();
  }, [composer, gl, size, invalidate]);
  useEffect(() => () => composer.dispose(), [composer]);
  const frames = useRef(0);
  useFrame(() => {
    composer.render();
    // Counts drawn frames, so a check can tell an idle scene from one that keeps drawing.
    gl.domElement.dataset.frames = String((frames.current += 1));
  }, 1);
  return null;
}
