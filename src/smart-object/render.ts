import type { Bounds, Layer, PsdDocument, Quad } from "../psd/model.ts";
import { placedData } from "../psd/pixels.ts";
import { samplePyramid } from "../raster/sample.ts";
import type { Pyramid } from "../raster/sample.ts";
import { rasterizeTriangle, textureGradient } from "../raster/triangle.ts";
import type { Vertex } from "../raster/triangle.ts";
import { contentOf, releaseContent } from "./content.ts";
import { homography, project, rectCorners } from "./homography.ts";
import { hullOf, identityGrid, isIdentity, meshGridOf, tessellate } from "./mesh.ts";
import type { MeshGrid } from "./mesh.ts";
import type { DocumentRenderer } from "./content.ts";

/** Straight 8-bit RGBA pixels placed at `bounds` in the document. */
export interface SmartObjectPixels {
  bounds: Bounds;
  image: { width: number; height: number; data: Uint8ClampedArray };
}

export type SmartObjectRender = { pixels: SmartObjectPixels } | { reason: string };

/** Coverage sub-samples per pixel along each axis: they antialias the edges of the surface. */
const SUPERSAMPLE = 2;
/**
 * Added to the mip level. Photoshop's reduction is sharper than a trilinear filter at the exact
 * level: -0.5 gave the best match to the stored pixels over the corpus.
 */
const LOD_BIAS = -0.5;
/** Lattice steps per patch for a plain perspective: fine enough to follow the homography. */
const PERSPECTIVE_DIVISIONS = 64;
/**
 * Lattice steps per patch for a deformed mesh, measured rather than known: an 8-step lattice of
 * flat triangles matches Photoshop exactly on some meshes and stays within half a pixel on others.
 */
const WARP_DIVISIONS = 8;

const emptyImage = () => ({ width: 0, height: 0, data: new Uint8ClampedArray(0) });

/** Stands for a point on or behind the horizon: its cells are not drawn. */
const OFF_HORIZON: readonly [number, number] = [NaN, NaN];

const renders = new WeakMap<Layer, SmartObjectRender>();

/**
 * Why the layer cannot be recomputed from its content, or `undefined` when it can. Its stored
 * pixels stay the better source in that case.
 */
export function unrenderable(layer: Layer): string | undefined {
  const smart = layer.smartObject;
  if (!smart) return "not a smart object";
  if (smart.warp.style !== "none" && smart.warp.style !== "custom") {
    return `${smart.warp.style} warp is not rendered`;
  }
  if (smart.warp.style === "custom" && !meshGridOf(placedData(layer)?.warp)) {
    return "the warp mesh is not usable";
  }
  if (smart.filters.some((filter) => filter.enabled)) return "smart filters are not rendered";
  return undefined;
}

/**
 * Renders a smart object from its content: the content goes through the warp mesh, then through
 * a homography that sends the hull of the mesh onto the placement quad. Memoized per layer.
 */
export function renderSmartObject(
  doc: PsdDocument,
  layer: Layer,
  renderEmbedded: DocumentRenderer,
): SmartObjectRender {
  let render = renders.get(layer);
  if (!render) {
    render = compute(doc, layer, renderEmbedded);
    renders.set(layer, render);
  }
  return render;
}

function compute(
  doc: PsdDocument,
  layer: Layer,
  renderEmbedded: DocumentRenderer,
): SmartObjectRender {
  const smart = layer.smartObject;
  const placed = placedData(layer);
  if (!smart || !placed) return { reason: "not a smart object" };
  const content = contentOf(doc, smart, renderEmbedded);
  if ("reason" in content) {
    releaseContent(doc, smart);
    return content;
  }
  // Styles without a mesh of their own draw the content flat, in the quad.
  const grid = meshGridOf(placed.warp) ?? identityGrid();
  const { pyramid, width, height } = content;
  try {
    return { pixels: warpToDocument(pyramid, width, height, grid, smart.quad, doc) };
  } catch (error) {
    // A degenerate quad or hull has no homography: draw the stored pixels instead of failing.
    return { reason: error instanceof Error ? error.message : String(error) };
  } finally {
    releaseContent(doc, smart);
  }
}

/**
 * Draws a texture through a mesh onto a quad. Photoshop stores the placement of a warped layer
 * as the quad that the hull of the control points (their bounding box) is mapped to.
 *
 * The mesh is tessellated into cells, each split into two triangles from its top-left to its
 * bottom-right corner, filled with affine texture mapping. Two models place the vertices, and
 * the stored pixels decide which applies:
 * - no warp, or a custom mesh that is the identity grid, is a plain perspective: the surface
 *   goes through the homography point by point. Drawing the identity mesh as a cage instead
 *   loses 9 dB;
 * - a deformed mesh is a cage drawn in the document: the homography moves the control points
 *   and the Bezier surface is built from those. Projecting the surface instead misses by
 *   several pixels.
 */
export function warpToDocument(
  texture: Pyramid,
  width: number,
  height: number,
  grid: MeshGrid,
  quad: Quad,
  canvas: { width: number; height: number },
): SmartObjectPixels {
  const hull = hullOf(grid);
  const map = homography(rectCorners(hull.left, hull.top, hull.right, hull.bottom), quad);
  let mesh;
  if (isIdentity(grid, hull)) {
    mesh = tessellate(grid, PERSPECTIVE_DIVISIONS);
    for (let i = 0; i < mesh.xy.length; i += 2) {
      const p = project(map, mesh.xy[i]!, mesh.xy[i + 1]!) ?? OFF_HORIZON;
      mesh.xy[i] = p[0];
      mesh.xy[i + 1] = p[1];
    }
  } else {
    const points = grid.points.map(([x, y]) => project(map, x, y) ?? OFF_HORIZON);
    mesh = tessellate({ ...grid, points }, WARP_DIVISIONS);
  }
  const count = mesh.width * mesh.height;
  const points = mesh.xy;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < count; i++) {
    const x = points[i * 2]!;
    const y = points[i * 2 + 1]!;
    if (Number.isNaN(x) || Number.isNaN(y)) continue;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  // Every vertex is behind the horizon: nothing to draw.
  if (!Number.isFinite(minX)) {
    return { bounds: { left: 0, top: 0, right: 0, bottom: 0 }, image: emptyImage() };
  }
  const left = Math.max(0, Math.floor(minX));
  const top = Math.max(0, Math.floor(minY));
  const right = Math.min(canvas.width, Math.ceil(maxX));
  const bottom = Math.min(canvas.height, Math.ceil(maxY));
  const bounds: Bounds = { left, top, right: Math.max(left, right), bottom: Math.max(top, bottom) };
  const w = bounds.right - left;
  const h = bounds.bottom - top;
  const image = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
  if (w === 0 || h === 0) return { bounds, image };

  const samples = SUPERSAMPLE * SUPERSAMPLE;
  const sum = new Float32Array(w * h * 4);
  const hits = new Uint8Array(w * h);
  const tmp = new Float32Array(4);
  const vertex = (i: number, j: number): Vertex | undefined => {
    const k = (j * mesh.width + i) * 2;
    const x = points[k]!;
    if (Number.isNaN(x)) return undefined;
    return {
      x: x - left,
      y: points[k + 1]! - top,
      u: (i / (mesh.width - 1)) * width,
      v: (j / (mesh.height - 1)) * height,
    };
  };
  const fill = (a: Vertex | undefined, b: Vertex | undefined, c: Vertex | undefined) => {
    if (!a || !b || !c) return;
    const lod = levelOfDetail(a, b, c);
    rasterizeTriangle(a, b, c, w, h, SUPERSAMPLE, (px, py, covered, u, v) => {
      const at = py * w + px;
      // Where surfaces fold over each other, the first ones drawn keep the pixel.
      const share = Math.min(covered, samples - hits[at]!);
      if (share <= 0) return;
      hits[at]! += share;
      samplePyramid(texture, u, v, lod, tmp);
      const o = at * 4;
      for (let k = 0; k < 4; k++) sum[o + k]! += tmp[k]! * share;
    });
  };
  for (let j = 0; j + 1 < mesh.height; j++) {
    for (let i = 0; i + 1 < mesh.width; i++) {
      const a = vertex(i, j);
      const b = vertex(i + 1, j);
      const c = vertex(i + 1, j + 1);
      const d = vertex(i, j + 1);
      fill(a, b, c);
      fill(a, c, d);
    }
  }
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    const alpha = sum[o + 3]! / samples;
    if (alpha <= 0) continue;
    // Average the premultiplied samples, then un-premultiply.
    for (let k = 0; k < 3; k++) image.data[o + k] = (sum[o + k]! / samples / alpha) * 255;
    image.data[o + 3] = alpha * 255;
  }
  return { bounds, image };
}

/**
 * Mip level for a triangle: the texels per pixel, along its longest screen axis, of one sub-sample.
 * Reading a reduced level there is what keeps a shrunk checkerboard from aliasing.
 */
function levelOfDetail(a: Vertex, b: Vertex, c: Vertex): number {
  const gradient = textureGradient(a, b, c);
  if (!gradient) return 0;
  const { dudx, dudy, dvdx, dvdy } = gradient;
  const texelsPerPixel = Math.max(Math.hypot(dudx, dvdx), Math.hypot(dudy, dvdy));
  return Math.max(0, Math.log2(texelsPerPixel) + LOD_BIAS);
}
