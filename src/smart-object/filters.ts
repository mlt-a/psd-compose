import type { Filter } from "ag-psd";
import type { Bounds, Layer } from "../psd/model.ts";
import { displacementMap, placedData } from "../psd/pixels.ts";
import { SUPPORTED_FILTERS } from "../psd/read.ts";
import { gaussianBlur } from "../raster/blur.ts";
import type { Raster } from "../raster/buffer.ts";
import { buildPyramid } from "../raster/sample.ts";
import { drawLattices } from "./draw.ts";
import type { Lattice, SmartObjectPixels } from "./draw.ts";
import { homography, project, rectCorners } from "./homography.ts";
import type { Point } from "./homography.ts";

/** Lattice steps per source quad of a perspective warp. */
const QUAD_DIVISIONS = 64;

const OFF_HORIZON: readonly [number, number] = [NaN, NaN];

/** The enabled filters of a smart object, in the order Photoshop applies them. */
function enabledFilters(layer: Layer): Filter[] {
  const infos = layer.smartObject?.filters ?? [];
  const list = placedData(layer)?.filter?.list ?? [];
  return list.filter((_, i) => infos[i]?.enabled);
}

export function hasFilters(layer: Layer): boolean {
  return enabledFilters(layer).length > 0;
}

/** Why a filter of the layer cannot be applied, or `undefined`. */
export function unfilterable(layer: Layer): string | undefined {
  for (const filter of enabledFilters(layer)) {
    if (!SUPPORTED_FILTERS.has(filter.type)) return `${filter.type} smart filter is not rendered`;
    if (filter.type === "perspective warp" && !quadsOf(filter.filter)) {
      return "the perspective warp has no usable quads";
    }
    if (filter.type === "displace" && !displacementMap(layer)) {
      return "the displacement map is not available";
    }
  }
  return undefined;
}

/**
 * Applies the smart filters, in order, to the layer as it sits in the document: the filters work
 * after the transformation, and on pixels that may lie up to `margin` outside the canvas. The
 * result is cropped to the canvas.
 */
export function applyFilters(
  layer: Layer,
  pixels: SmartObjectPixels,
  canvas: { width: number; height: number },
  margin: number,
): SmartObjectPixels {
  const limit: Bounds = {
    left: -margin,
    top: -margin,
    right: canvas.width + margin,
    bottom: canvas.height + margin,
  };
  let result = pixels;
  for (const filter of enabledFilters(layer)) {
    if (filter.type === "gaussian blur") {
      // Photoshop's radius is the standard deviation: half of it loses 25 dB against the stored pixels.
      result = blur(result, filter.filter.radius.value, limit);
    } else if (filter.type === "perspective warp") {
      result = perspectiveWarp(result, filter.filter, limit);
    } else if (filter.type === "displace") {
      result = displace(result, filter.filter, displacementMap(layer)!, canvas, limit);
    }
  }
  return crop(result, { left: 0, top: 0, right: canvas.width, bottom: canvas.height });
}

function crop(pixels: SmartObjectPixels, to: Bounds): SmartObjectPixels {
  const { bounds, image } = pixels;
  const left = Math.max(bounds.left, to.left);
  const top = Math.max(bounds.top, to.top);
  const right = Math.max(left, Math.min(bounds.right, to.right));
  const bottom = Math.max(top, Math.min(bounds.bottom, to.bottom));
  if (
    left === bounds.left &&
    top === bounds.top &&
    right === bounds.right &&
    bottom === bounds.bottom
  ) {
    return pixels;
  }
  const width = right - left;
  const height = bottom - top;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const from = ((top - bounds.top + y) * image.width + (left - bounds.left)) * 4;
    data.set(image.data.subarray(from, from + width * 4), y * width * 4);
  }
  return { bounds: { left, top, right, bottom }, image: { width, height, data } };
}

/** Blurs premultiplied pixels, on a canvas grown by the reach of the kernel. */
function blur(pixels: SmartObjectPixels, sigma: number, limit: Bounds): SmartObjectPixels {
  const { bounds, image } = pixels;
  if (!(sigma > 0) || image.width === 0 || image.height === 0) return pixels;
  const grow = Math.ceil(sigma * 3);
  const left = Math.max(limit.left, bounds.left - grow);
  const top = Math.max(limit.top, bounds.top - grow);
  const right = Math.min(limit.right, bounds.right + grow);
  const bottom = Math.min(limit.bottom, bounds.bottom + grow);
  const width = right - left;
  const height = bottom - top;
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const from = (y * image.width + x) * 4;
      const alpha = image.data[from + 3]! / 255;
      const to = ((bounds.top - top + y) * width + (bounds.left - left + x)) * 4;
      for (let c = 0; c < 3; c++) data[to + c] = (image.data[from + c]! / 255) * alpha;
      data[to + 3] = alpha;
    }
  }
  gaussianBlur(data, width, height, sigma);
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < out.length; i += 4) {
    const alpha = data[i + 3]!;
    if (alpha <= 0) continue;
    for (let c = 0; c < 3; c++) out[i + c] = (data[i + c]! / alpha) * 255;
    out[i + 3] = alpha * 255;
  }
  return { bounds: { left, top, right, bottom }, image: { width, height, data: out } };
}

export type PerspectiveWarp = Extract<Filter, { type: "perspective warp" }>["filter"];

/** The quads as four corner points each, from source to warped, when the descriptor is sound. */
function quadsOf(filter: PerspectiveWarp): { from: Point[]; to: Point[] }[] | undefined {
  const { quads, vertices, warpedVertices } = filter;
  if (!quads?.length || vertices?.length !== warpedVertices?.length) return undefined;
  const point = (list: PerspectiveWarp["vertices"], i: number): Point | undefined => {
    const v = list[i];
    return v ? [v.x.value, v.y.value] : undefined;
  };
  const result: { from: Point[]; to: Point[] }[] = [];
  for (const indices of quads) {
    if (indices.length !== 4) return undefined;
    const from = indices.map((i) => point(vertices, i));
    const to = indices.map((i) => point(warpedVertices, i));
    if (from.includes(undefined) || to.includes(undefined)) return undefined;
    result.push({ from: from as Point[], to: to as Point[] });
  }
  return result;
}

/** Corners at least this wide (degrees, in the source) are seams or edges, not notches. */
const NOTCH_ANGLE = 135;

/**
 * The corners of the quads' outline that look into a notch: a vertex with exactly two free edges
 * (edges of a single quad), from two different quads, closer than a straight angle. The triangle
 * they span fills the notch. Wider corners are the offset ends of a straight outline: filling
 * them would throw a large triangle out of the quads.
 */
export function notchTriangles(filter: PerspectiveWarp): [number, number, number][] {
  const { quads, vertices } = filter;
  const owners = new Map<string, number[]>();
  const key = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  for (const [q, indices] of quads.entries()) {
    for (const [i, a] of indices.entries()) {
      const k = key(a, indices[(i + 1) % indices.length]!);
      owners.set(k, [...(owners.get(k) ?? []), q]);
    }
  }
  const free = new Map<number, { other: number; quad: number }[]>();
  for (const [q, indices] of quads.entries()) {
    for (const [i, a] of indices.entries()) {
      const b = indices[(i + 1) % indices.length]!;
      if (owners.get(key(a, b))!.length !== 1) continue;
      free.set(a, [...(free.get(a) ?? []), { other: b, quad: q }]);
      free.set(b, [...(free.get(b) ?? []), { other: a, quad: q }]);
    }
  }
  const triangles: [number, number, number][] = [];
  for (const [vertex, edges] of free) {
    const [e, f] = edges;
    const v = vertices[vertex];
    const a = vertices[e?.other ?? -1];
    const b = vertices[f?.other ?? -1];
    if (edges.length !== 2 || e!.quad === f!.quad || !v || !a || !b) continue;
    const ax = a.x.value - v.x.value;
    const ay = a.y.value - v.y.value;
    const bx = b.x.value - v.x.value;
    const by = b.y.value - v.y.value;
    const angle = Math.acos((ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by)));
    if (angle < (NOTCH_ANGLE * Math.PI) / 180) triangles.push([vertex, e!.other, f!.other]);
  }
  return triangles;
}

/**
 * The perspective warp filter: each source quad of the layer is sent to its warped quad by its
 * own homography. The quads share their edges, so they are drawn as lattices into the same
 * pixels, where coverage adds up and leaves no seam. A notch in their outline is filled last by
 * an affine triangle, so it never covers a quad. Anything else outside the quads is dropped:
 * Photoshop draws it through a smooth, tessellated fill that is not identified yet.
 */
export function perspectiveWarp(
  pixels: SmartObjectPixels,
  filter: PerspectiveWarp,
  limit: Bounds,
): SmartObjectPixels {
  const quads = quadsOf(filter)!;
  const { bounds, image } = pixels;
  // One transparent pixel around the image, so that clamped edge samples read as empty.
  const width = image.width + 2;
  const height = image.height + 2;
  const padded = { width, height, data: new Uint8ClampedArray(width * height * 4) };
  for (let y = 0; y < image.height; y++) {
    const from = y * image.width * 4;
    padded.data.set(image.data.subarray(from, from + image.width * 4), ((y + 1) * width + 1) * 4);
  }
  const unit = rectCorners(0, 0, 1, 1);
  const n = QUAD_DIVISIONS + 1;
  const lattices = quads.map(({ from, to }): Lattice => {
    const toTexture = from.map(([x, y]): Point => [x - bounds.left + 1, y - bounds.top + 1]);
    const source = homography(unit, toTexture);
    const target = homography(unit, to);
    const xy = new Float64Array(n * n * 2);
    const uv = new Float64Array(n * n * 2);
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const s = i / QUAD_DIVISIONS;
        const t = j / QUAD_DIVISIONS;
        const at = (j * n + i) * 2;
        const p = project(target, s, t) ?? OFF_HORIZON;
        const q = project(source, s, t) ?? OFF_HORIZON;
        xy[at] = p[0];
        xy[at + 1] = p[1];
        uv[at] = q[0];
        uv[at + 1] = q[1];
      }
    }
    return { width: n, height: n, xy, uv };
  });
  const { vertices, warpedVertices } = filter;
  for (const corners of notchTriangles(filter)) {
    const xy = new Float64Array(8).fill(NaN);
    const uv = new Float64Array(8).fill(NaN);
    // A 2x2 lattice has its fourth vertex off the horizon, which leaves one triangle.
    for (const [k, vertex] of corners.entries()) {
      const at = k === 2 ? 3 : k;
      xy[at * 2] = warpedVertices[vertex]!.x.value;
      xy[at * 2 + 1] = warpedVertices[vertex]!.y.value;
      uv[at * 2] = vertices[vertex]!.x.value - bounds.left + 1;
      uv[at * 2 + 1] = vertices[vertex]!.y.value - bounds.top + 1;
    }
    lattices.push({ width: 2, height: 2, xy, uv });
  }
  return drawLattices(buildPyramid(padded), width, height, lattices, limit);
}

type Displace = Extract<Filter, { type: "displace" }>["filter"];

/**
 * The displace filter: each pixel reads the layer at an offset set by the map under it. The map
 * is stretched over the canvas, 128 leaves a pixel in place, and a scale of 100% moves it by up
 * to 128 px, the red channel horizontally and the green one vertically. Measured against the
 * stored pixels: a map stretched over the layer instead loses 6 dB.
 */
function displace(
  pixels: SmartObjectPixels,
  filter: Displace,
  map: Raster,
  canvas: { width: number; height: number },
  limit: Bounds,
): SmartObjectPixels {
  const { bounds, image } = pixels;
  if (image.width === 0 || image.height === 0) return pixels;
  const { horizontalScale, verticalScale } = filter;
  const left = Math.max(limit.left, bounds.left - Math.ceil(Math.abs(horizontalScale)));
  const top = Math.max(limit.top, bounds.top - Math.ceil(Math.abs(verticalScale)));
  const right = Math.min(limit.right, bounds.right + Math.ceil(Math.abs(horizontalScale)));
  const bottom = Math.min(limit.bottom, bounds.bottom + Math.ceil(Math.abs(verticalScale)));
  const width = right - left;
  const height = bottom - top;
  const out = new Uint8ClampedArray(width * height * 4);
  // Premultiplied channel `c` of a layer pixel; outside the layer is transparent.
  const texel = (x: number, y: number, c: number): number => {
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) return 0;
    const o = (y * image.width + x) * 4;
    const alpha = image.data[o + 3]! / 255;
    return c === 3 ? alpha : (image.data[o + c]! / 255) * alpha;
  };
  const mapAt = (position: number, extent: number, size: number) =>
    Math.min(size - 1, Math.max(0, Math.floor(((position + 0.5) / extent) * size)));
  const mixed = [0, 0, 0, 0];
  for (let y = 0; y < height; y++) {
    const my = mapAt(top + y, canvas.height, map.height);
    for (let x = 0; x < width; x++) {
      const m = (my * map.width + mapAt(left + x, canvas.width, map.width)) * 4;
      const sx = left + x - bounds.left + ((map.data[m]! - 128) * horizontalScale) / 100;
      const sy = top + y - bounds.top + ((map.data[m + 1]! - 128) * verticalScale) / 100;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      for (let c = 0; c < 4; c++) {
        mixed[c] =
          texel(x0, y0, c) * (1 - fx) * (1 - fy) +
          texel(x0 + 1, y0, c) * fx * (1 - fy) +
          texel(x0, y0 + 1, c) * (1 - fx) * fy +
          texel(x0 + 1, y0 + 1, c) * fx * fy;
      }
      const alpha = mixed[3]!;
      if (alpha <= 0) continue;
      const o = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) out[o + c] = (mixed[c]! / alpha) * 255;
      out[o + 3] = alpha * 255;
    }
  }
  return { bounds: { left, top, right, bottom }, image: { width, height, data: out } };
}
