import type { Bounds } from "../psd/model.ts";
import { samplePyramid } from "../raster/sample.ts";
import type { Pyramid } from "../raster/sample.ts";
import { rasterizeTriangle, textureGradient } from "../raster/triangle.ts";
import type { Vertex } from "../raster/triangle.ts";

/** Straight 8-bit RGBA pixels placed at `bounds` in the document. */
export interface SmartObjectPixels {
  bounds: Bounds;
  image: { width: number; height: number; data: Uint8ClampedArray };
}

/**
 * A lattice of points in the document, row by row. A vertex without a finite position (behind
 * the horizon) is not drawn. `uv` holds the texture position of each vertex; without it the
 * lattice spreads over the whole texture.
 */
export interface Lattice {
  width: number;
  height: number;
  xy: Float64Array;
  uv?: Float64Array;
}

/** Coverage sub-samples per pixel along each axis: they antialias the edges of the surface. */
const SUPERSAMPLE = 2;
/**
 * Added to the mip level. Photoshop's reduction is sharper than a trilinear filter at the exact
 * level: -0.5 gave the best match to the stored pixels over the corpus.
 */
const LOD_BIAS = -0.5;

/** The document rectangle grown by `margin` on every side. */
export function marginBounds(canvas: { width: number; height: number }, margin: number): Bounds {
  return {
    left: -margin,
    top: -margin,
    right: canvas.width + margin,
    bottom: canvas.height + margin,
  };
}

/** Premultiplied float RGBA of a straight 8-bit image, placed at (`dx`, `dy`) in a `width` by `height` buffer. */
export function premultiply(
  image: SmartObjectPixels["image"],
  width: number,
  height: number,
  dx = 0,
  dy = 0,
): Float32Array {
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const from = (y * image.width + x) * 4;
      const alpha = image.data[from + 3]! / 255;
      const to = ((y + dy) * width + x + dx) * 4;
      for (let c = 0; c < 3; c++) data[to + c] = (image.data[from + c]! / 255) * alpha;
      data[to + 3] = alpha;
    }
  }
  return data;
}

/** Straight 8-bit RGBA from premultiplied float RGBA. */
export function unpremultiply(data: Float32Array): Uint8ClampedArray {
  const out = new Uint8ClampedArray(data.length);
  for (let i = 0; i < out.length; i += 4) {
    const alpha = data[i + 3]!;
    if (alpha <= 0) continue;
    for (let c = 0; c < 3; c++) out[i + c] = (data[i + c]! / alpha) * 255;
    out[i + 3] = alpha * 255;
  }
  return out;
}

const emptyImage = () => ({ width: 0, height: 0, data: new Uint8ClampedArray(0) });

/**
 * Draws a texture through lattices of cells, each split into two triangles from its top-left to
 * its bottom-right corner and filled with affine texture mapping. The result covers the part of
 * the lattices that falls inside `limit`.
 */
export function drawLattices(
  texture: Pyramid,
  width: number,
  height: number,
  lattices: Lattice[],
  limit: Bounds,
): SmartObjectPixels {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const { xy } of lattices) {
    for (let i = 0; i < xy.length; i += 2) {
      const x = xy[i]!;
      const y = xy[i + 1]!;
      if (Number.isNaN(x) || Number.isNaN(y)) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  // Every vertex is behind the horizon: nothing to draw.
  if (!Number.isFinite(minX)) {
    return { bounds: { left: 0, top: 0, right: 0, bottom: 0 }, image: emptyImage() };
  }
  const left = Math.max(limit.left, Math.floor(minX));
  const top = Math.max(limit.top, Math.floor(minY));
  const right = Math.min(limit.right, Math.ceil(maxX));
  const bottom = Math.min(limit.bottom, Math.ceil(maxY));
  const bounds: Bounds = { left, top, right: Math.max(left, right), bottom: Math.max(top, bottom) };
  const w = bounds.right - left;
  const h = bounds.bottom - top;
  const image = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
  if (w === 0 || h === 0) return { bounds, image };

  const samples = SUPERSAMPLE * SUPERSAMPLE;
  const sum = new Float32Array(w * h * 4);
  const hits = new Uint8Array(w * h);
  const tmp = new Float32Array(4);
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
  for (const mesh of lattices) {
    const vertex = (i: number, j: number): Vertex | undefined => {
      const at = j * mesh.width + i;
      const x = mesh.xy[at * 2]!;
      if (Number.isNaN(x)) return undefined;
      return {
        x: x - left,
        y: mesh.xy[at * 2 + 1]! - top,
        u: mesh.uv ? mesh.uv[at * 2]! : (i / (mesh.width - 1)) * width,
        v: mesh.uv ? mesh.uv[at * 2 + 1]! : (j / (mesh.height - 1)) * height,
      };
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
