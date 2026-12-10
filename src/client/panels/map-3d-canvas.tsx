import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Canvas, useFrame, useThree, type ThreeEvent } from '@react-three/fiber';
import { Html, Line, OrbitControls } from '@react-three/drei';
import { Color, Object3D, Sphere, Vector2, Vector3, type InstancedMesh } from 'three';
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
  initialCameraPosition,
  nodeSize,
  statusColor,
  type Graph3d,
  type Graph3dEdge,
} from '../graph-3d.ts';

export interface Map3dCanvasProps {
  graph: Graph3d;
  visible: ReadonlySet<string>;
  edges: readonly Graph3dEdge[];
  /** Files that carry a change or an impact; everything else dims while any exist. */
  highlighted: ReadonlySet<string>;
  /** Changes when the highlighted set changes, so the camera frames it again. */
  frameKey: string;
  selectedId?: string;
  lines: ReadonlyMap<string, number>;
  showLabels: boolean;
  showEdges: boolean;
  showClusters: boolean;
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
const edgeKey = (edge: Graph3dEdge) => `${edge.from}>${edge.to}`;

export default function Map3dCanvas(props: Map3dCanvasProps) {
  const radius = useMemo(() => boundingRadius(props.graph.nodes.map((node) => node.position)), [props.graph]);
  const position = useMemo(() => initialCameraPosition(radius), [radius]);
  const labelLayer = useRef<HTMLDivElement>(null as unknown as HTMLDivElement);
  return (
    <>
    <div ref={labelLayer} className="map3d-labels" />
    <Canvas
      frameloop="demand"
      dpr={[1, 1.5]}
      camera={{ position: [...position], fov: cameraFov, near: 0.1, far: 1000 }}
      gl={{ antialias: true, alpha: true }}
      aria-label="Landed files as a 3D graph"
      onCreated={props.onReady}
    >
      <color attach="background" args={[sceneBackground]} />
      <ambientLight intensity={1.2} />
      <directionalLight position={[20, 30, 20]} intensity={2} />
      <Scene {...props} labelLayer={labelLayer} />
      <OrbitControls makeDefault enableDamping dampingFactor={0.1} maxDistance={400} />
      <Bloom />
    </Canvas>
    </>
  );
}

function Scene({ labelLayer, graph, visible, edges, highlighted, frameKey, selectedId, lines, showLabels, showEdges, showClusters, reducedMotion, onSelect }: Map3dCanvasProps & { labelLayer: RefObject<HTMLElement> }) {
  const { invalidate, camera, gl, controls } = useThree();
  const mesh = useRef<InstancedMesh>(null);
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
      position.set(node.position, index * 3);
      const size = node.kind === 'file' && lines.has(node.path) ? nodeSize(lines.get(node.path)) : node.size;
      const dimmed = (focus.size > 0 && !focus.has(node.id)) || (highlighted.size > 0 && !highlighted.has(node.id));
      scale[index] = visible.has(node.id) ? size * (node.id === selectedId ? 1.5 : dimmed ? 0.6 : highlighted.has(node.id) ? 1.6 : 1) : 0;
      paint.set(node.kind === 'directory' ? graph.clusters[node.cluster].color : statusColor(node.status));
      if (dimmed) paint.multiplyScalar(dimFactor);
      color.set([paint.r, paint.g, paint.b], index * 3);
    });
    return { position, scale, color };
  }, [graph, visible, focus, highlighted, selectedId, lines, count]);

  const live = useRef({
    ids: [] as string[],
    position: new Float32Array(count * 3),
    scale: new Float32Array(count),
    color: new Float32Array(count * 3),
    edgeEpoch: 0,
    delays: new Map<string, number>(),
    /** Time after which unfinished easing snaps to its targets, so slow frames cannot keep the loop running. */
    deadline: 0,
    fly: undefined as undefined | { start: number; fromCamera: Vector3; toCamera: Vector3; fromTarget: Vector3; toTarget: Vector3 },
  });
  const lineRefs = useRef(new Map<string, { geometry: { setPositions: (positions: number[]) => void } } | null>());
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
        position.set(node.position, index * 3);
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
    instances.boundingSphere = new Sphere(new Vector3(), graph3dLimits.radius * 2);
    invalidate();
  }, [graph, invalidate]);

  useEffect(() => {
    live.current.deadline = performance.now() / 1000 + easeSeconds;
    invalidate();
  }, [targets, reducedMotion, invalidate]);

  // Edges grow again, nearest to the focused node first, when the focus or the edge set changes.
  useEffect(() => {
    const origin = selectedId ?? graph.nodes.find((node) => node.status !== 'other')?.id;
    const distance = origin ? bfsDistances(edges, origin) : new Map<string, number>();
    const delays = new Map<string, number>();
    for (const edge of edges) {
      delays.set(edgeKey(edge), Math.min(distance.get(edge.from) ?? 8, distance.get(edge.to) ?? 8) * growStagger);
    }
    live.current.delays = delays;
    live.current.edgeEpoch = performance.now() / 1000;
    invalidate();
  }, [edges, selectedId, graph, invalidate]);

  // The camera flies to frame the selected node and its neighbours, or the highlighted files, or the whole graph.
  const framed = useRef<string | undefined>(undefined);
  useEffect(() => {
    const orbit = controls as unknown as OrbitControlsImpl | null;
    if (!orbit) return;
    const key = `${frameKey}|${selectedId ?? ''}`;
    if (framed.current === key) return;
    const first = framed.current === undefined;
    framed.current = key;
    if (first && !selectedId && !frameKey) return;
    const ids = selectedId ? focus : highlighted.size ? highlighted : new Set(graph.nodes.map((node) => node.id));
    const members = [...ids].map((id) => graph.nodes[indexOf.get(id) ?? -1]).filter((node) => node && visible.has(node.id));
    if (!members.length) return;
    const { center, distance } = frameDistance(members.map((node) => node.position));
    const offset = camera.position.clone().sub(orbit.target);
    if (offset.lengthSq() < 1e-6) offset.set(0.35, 0.25, 0.9);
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
    // The camera only moves when the selection or the highlighted set changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, frameKey, controls]);

  useFrame((_, delta) => {
    const instances = mesh.current;
    if (!instances) return;
    const state = live.current;
    const now = performance.now() / 1000;
    const mix = reducedMotion || now > state.deadline ? 1 : 1 - Math.exp(-easeSpeed * Math.min(delta, 0.25));
    let moving = false;
    const approach = (current: Float32Array, target: Float32Array, index: number) => {
      const next = current[index] + (target[index] - current[index]) * mix;
      current[index] = Math.abs(target[index] - next) < settled ? target[index] : next;
      if (current[index] !== target[index]) moving = true;
    };
    for (let index = 0; index < count; index += 1) {
      for (let axis = 0; axis < 3; axis += 1) {
        approach(state.position, targets.position, index * 3 + axis);
        approach(state.color, targets.color, index * 3 + axis);
      }
      approach(state.scale, targets.scale, index);
      dummy.position.set(state.position[index * 3], state.position[index * 3 + 1], state.position[index * 3 + 2]);
      dummy.scale.setScalar(Math.max(state.scale[index], 0.0001));
      dummy.updateMatrix();
      instances.setMatrixAt(index, dummy.matrix);
      instances.setColorAt(index, paint.setRGB(state.color[index * 3], state.color[index * 3 + 1], state.color[index * 3 + 2]));
    }
    instances.instanceMatrix.needsUpdate = true;
    if (instances.instanceColor) instances.instanceColor.needsUpdate = true;

    for (const edge of edges) {
      const line = lineRefs.current.get(edgeKey(edge));
      const from = indexOf.get(edge.from);
      const to = indexOf.get(edge.to);
      if (!line || from === undefined || to === undefined) continue;
      const progress = reducedMotion ? 1 : Math.min(1, Math.max(0, (now - state.edgeEpoch - (state.delays.get(edgeKey(edge)) ?? 0)) / growSeconds));
      if (progress < 1) moving = true;
      const a = state.position.subarray(from * 3, from * 3 + 3);
      const b = state.position.subarray(to * 3, to * 3 + 3);
      line.geometry.setPositions([a[0], a[1], a[2], a[0] + (b[0] - a[0]) * progress, a[1] + (b[1] - a[1]) * progress, a[2] + (b[2] - a[2]) * progress]);
    }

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
    if (moving) invalidate();
  });

  // Up to three files nearest to the cursor get a label.
  useEffect(() => {
    const element = gl.domElement;
    const point = new Vector3();
    const onMove = (event: PointerEvent) => {
      const box = element.getBoundingClientRect();
      const x = event.clientX - box.left;
      const y = event.clientY - box.top;
      const ranked: Array<[number, number]> = [];
      graph.nodes.forEach((node, index) => {
        if (node.kind !== 'file' || !visible.has(node.id)) return;
        point.set(...node.position).project(camera);
        const distance = Math.hypot(((point.x + 1) / 2) * box.width - x, ((1 - point.y) / 2) * box.height - y);
        if (point.z < 1 && distance < 160) ranked.push([distance, index]);
      });
      const next = ranked.sort((left, right) => left[0] - right[0]).slice(0, 3).map(([, index]) => index);
      setNearest((previous) => (previous.length === next.length && previous.every((value, at) => value === next[at]) ? previous : next));
    };
    const onLeave = () => setNearest([]);
    element.addEventListener('pointermove', onMove);
    element.addEventListener('pointerleave', onLeave);
    return () => {
      element.removeEventListener('pointermove', onMove);
      element.removeEventListener('pointerleave', onLeave);
    };
  }, [graph, visible, camera, gl]);

  useEffect(() => {
    gl.domElement.style.cursor = hovered === undefined ? '' : 'pointer';
  }, [hovered, gl]);

  const hit = (event: ThreeEvent<PointerEvent | MouseEvent>) => {
    const index = event.instanceId;
    const node = index === undefined ? undefined : graph.nodes[index];
    return node && node.kind === 'file' && visible.has(node.id) ? index : undefined;
  };

  const labelled = new Set<number>();
  if (showLabels) {
    nearest.forEach((index) => labelled.add(index));
    if (hovered !== undefined) labelled.add(hovered);
    const selected = selectedId ? indexOf.get(selectedId) : undefined;
    if (selected !== undefined) labelled.add(selected);
  }

  return (
    <>
      <instancedMesh
        ref={mesh}
        key={count}
        args={[undefined, undefined, count]}
        onPointerMove={(event) => {
          const index = hit(event);
          if (index !== undefined) event.stopPropagation();
          setHovered(index);
        }}
        onPointerOut={() => setHovered(undefined)}
        onClick={(event) => {
          const index = hit(event);
          if (index === undefined) return;
          event.stopPropagation();
          onSelect(graph.nodes[index].path);
        }}
      >
        <sphereGeometry args={[1, 18, 14]} />
        <meshStandardMaterial roughness={0.45} metalness={0.1} />
      </instancedMesh>

      {showEdges && (
        <group>
          {edges.map((edge) => {
            const from = graph.nodes[indexOf.get(edge.from)!];
            const to = graph.nodes[indexOf.get(edge.to)!];
            const near =
              (focus.size === 0 || (focus.has(edge.from) && focus.has(edge.to))) &&
              (highlighted.size === 0 || highlighted.has(edge.from) || highlighted.has(edge.to));
            return (
              <Line
                key={edgeKey(edge)}
                ref={(line: unknown) => {
                  lineRefs.current.set(edgeKey(edge), line as never);
                }}
                points={[from.position, from.position]}
                color={edge.kind === 'impact' ? '#f59e0b' : '#64748b'}
                lineWidth={edge.kind === 'impact' ? 2 : 1}
                transparent
                opacity={near ? (edge.kind === 'impact' ? 0.9 : 0.45) : 0.1}
              />
            );
          })}
        </group>
      )}

      {showClusters &&
        graph.clusters.map((cluster) => (
          <Html key={`cluster:${cluster.name}`} position={[...cluster.center]} center portal={labelLayer} className="map3d-label map3d-cluster" style={{ color: cluster.labelColor }}>
            {cluster.label}
          </Html>
        ))}

      {[...labelled].map((index) => {
        const node = graph.nodes[index];
        return (
          <Html key={node.id} position={[...node.position]} center portal={labelLayer} className="map3d-label map3d-node-label" zIndexRange={[20, 10]}>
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
  useFrame(() => composer.render(), 1);
  return null;
}
