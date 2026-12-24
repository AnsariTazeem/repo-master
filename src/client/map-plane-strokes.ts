import {
  BufferAttribute, type BufferGeometry, DynamicDrawUsage, Float32BufferAttribute,
  InstancedBufferAttribute, InstancedBufferGeometry, InstancedInterleavedBuffer,
  InterleavedBufferAttribute, Mesh, ShaderMaterial, Vector2,
} from 'three';
import type { Graph3dEdge } from './graph-3d.ts';

/** Screen widths, in CSS pixels, not world units. Folder membership is
 * a hairline; recorded impact paths are also distinct without relying on hue. */
export const planeStrokeWidth = { parent: 0.85, impact: 1.85 } satisfies Record<Graph3dEdge['kind'], number>;

const vertexShader = `
  attribute vec3 startPoint, endPoint, startInk, endInk;
  attribute float strokeWidth;
  attribute vec2 nodeRadii;
  uniform vec2 viewport;
  varying vec3 ink;

  void main() {
    vec4 a = projectionMatrix * modelViewMatrix * vec4(startPoint, 1.0);
    vec4 b = projectionMatrix * modelViewMatrix * vec4(endPoint, 1.0);
    ink = mix(startInk, endInk, position.x);
    if (a.w <= 0.001 || b.w <= 0.001) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    vec2 displacement = (b.xy / b.w - a.xy / a.w) * 0.5 * viewport;
    float span = length(displacement);
    vec2 tangent = displacement / max(span, 0.0001);
    vec2 normal = vec2(-tangent.y, tangent.x);
    // Where there is room between glyphs, leave one pixel of paper between
    // node and line. Never shorten a crowded connector out of existence.
    vec2 radii = max(nodeRadii, vec2(0.0)) * (0.5 * viewport.y * projectionMatrix[1][1]) / vec2(a.w, b.w);
    float gap = smoothstep(3.0, 9.0, span - radii.x - radii.y);
    vec2 trims = (radii + 1.0) * gap;
    vec4 point = mix(a, b, position.x);
    float trim = mix(trims.x, -trims.y, position.x);
    vec2 offset = tangent * trim + normal * position.y * strokeWidth * 0.5;
    point.xy += offset * (2.0 / viewport) * point.w;
    gl_Position = point;
  }
`;

const fragmentShader = `
  varying vec3 ink;
  void main() {
    gl_FragColor = vec4(ink, 1.0);
    #include <colorspace_fragment>
  }
`;

/** WebGL native lines have no portable width. One instanced quad per visible
 * edge uses the same animated endpoints and linear vertex inks as the 3D lines.
 * No duplicate paths, graph filtering, second canvas, or rendering loop. */
export function createPlaneStrokes(source: BufferGeometry, edges: readonly Graph3dEdge[],
  ends: readonly (readonly [number, number])[]) {
  const position = source.getAttribute('position') as BufferAttribute;
  const color = source.getAttribute('color') as BufferAttribute;
  const geometry = new InstancedBufferGeometry();
  geometry.instanceCount = edges.length;
  geometry.setAttribute('position', new Float32BufferAttribute([0,-1,0, 1,-1,0, 0,1,0, 1,1,0], 3));
  geometry.setIndex([0,1,2, 2,1,3]);
  const pair = (attribute: BufferAttribute, from: string, to: string) => {
    const buffer = new InstancedInterleavedBuffer(attribute.array, 6, 1).setUsage(DynamicDrawUsage);
    geometry.setAttribute(from, new InterleavedBufferAttribute(buffer, 3, 0));
    geometry.setAttribute(to, new InterleavedBufferAttribute(buffer, 3, 3));
    return buffer;
  };
  const points = pair(position, 'startPoint', 'endPoint');
  const inks = pair(color, 'startInk', 'endInk');
  geometry.setAttribute('strokeWidth', new InstancedBufferAttribute(Float32Array.from(edges, edge => planeStrokeWidth[edge.kind]), 1));
  const radii = new InstancedBufferAttribute(new Float32Array(edges.length * 2), 2).setUsage(DynamicDrawUsage);
  geometry.setAttribute('nodeRadii', radii);
  const viewport = new Vector2(1,1);
  const material = new ShaderMaterial({ vertexShader, fragmentShader,
    uniforms: { viewport: { value: viewport } }, toneMapped: false, depthWrite: false });
  const mesh = new Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = -1;
  mesh.raycast = () => {};
  let positionVersion = -1, colorVersion = -1, sized = false;
  return {
    mesh,
    /** Called after existing node/edge animation but before the frame renders.
     * Share arrays by reference; only upload those whose source actually changed. */
    sync(width: number, height: number, scales: Float32Array, nodesChanged: boolean) {
      viewport.set(Math.max(1, width), Math.max(1, height));
      if (positionVersion !== position.version) {
        points.needsUpdate = true; positionVersion = position.version;
      }
      if (colorVersion !== color.version) {
        inks.needsUpdate = true; colorVersion = color.version;
      }
      if (!sized || nodesChanged) {
        sized = true;
        let changed = false;
        for (let i = 0; i < ends.length; i++) {
          const [from, to] = ends[i];
          const a = scales[from] ?? 0, b = scales[to] ?? 0;
          if (radii.getX(i) !== a || radii.getY(i) !== b) {
            radii.setXY(i, a, b); changed = true;
          }
        }
        if (changed) radii.needsUpdate = true;
      }
    },
    dispose() { geometry.dispose(); material.dispose(); },
  };
}
