import type { Filter } from "ag-psd";
import type { Bounds, Layer } from "../psd/model.ts";
import { addedDisplace, displacementMap, hasDisplacementMap, placedData } from "../psd/pixels.ts";
import type { Displacement } from "../psd/pixels.ts";
import { gaussianBlur } from "../raster/blur.ts";
import { buildPyramid } from "../raster/sample.ts";
import { drawLattices, marginBounds, premultiply, unpremultiply } from "./draw.ts";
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

/** A filter to apply: each displace carries its map, the file's or the one `--displace` added. */
type FilterStep =
  | Exclude<Filter, { type: "displace" }>
  | { type: "displace"; filter: Displacement };

/** The enabled filters of the file, then the displacement added by `--displace`. */
function filterSteps(layer: Layer): FilterStep[] {
  const steps = enabledFilters(layer).map((filter): FilterStep => {
    if (filter.type !== "displace") return filter;
    const { horizontalScale, verticalScale } = filter.filter;
    return {
      type: "displace",
      filter: { map: displacementMap(layer)!, horizontalScale, verticalScale },
    };
  });
  const added = addedDisplace(layer);
  return added ? [...steps, { type: "displace", filter: added }] : steps;
}

export function hasFilters(layer: Layer): boolean {
  return filterSteps(layer).length > 0;
}

/** Smart filters drawn from the content. A layer with any other filter keeps its stored pixels. */
export const RENDERED_FILTERS = new Set(["gaussian blur", "perspective warp", "displace"]);

/** Something that stops a smart object from being recomputed: its stored pixels are drawn. */
export interface RenderIssue {
  code: "warp" | "filter";
  /** Named in the warning. */
  feature: string;
  /** Given when a replacement is refused. */
  reason: string;
}

/**
 * The filters of the layer that cannot be applied, as the file describes them. The displacement
 * map is loaded later, from another file: `missingDisplacementMap` checks it.
 */
export function unfilterable(layer: Layer): RenderIssue[] {
  const issues: RenderIssue[] = [];
  for (const filter of enabledFilters(layer)) {
    if (!RENDERED_FILTERS.has(filter.type)) {
      const feature = `${filter.type} smart filter`;
      issues.push({ code: "filter", feature, reason: `${feature} is not rendered` });
    } else if (filter.type === "perspective warp" && !quadsOf(filter.filter)) {
      issues.push({
        code: "filter",
        feature: "perspective warp without usable quads",
        reason: "the perspective warp has no usable quads",
      });
    }
  }
  return issues;
}

export const NO_DISPLACEMENT_MAP: RenderIssue = {
  code: "filter",
  feature: "displace filter without its map",
  reason: "the displacement map is not available",
};

export function missingDisplacementMap(layer: Layer): RenderIssue | undefined {
  const displaces = enabledFilters(layer).some((filter) => filter.type === "displace");
  return displaces && !hasDisplacementMap(layer) ? NO_DISPLACEMENT_MAP : undefined;
}

/** How far a displacement can move a pixel: a map value of 0 or 255 moves it by 128 * scale / 100. */
const displaceReach = (scale: number) => Math.ceil((Math.abs(scale) * 128) / 100);

/**
 * How far outside the canvas the layer must be drawn for its filters to read all they need. The
 * reaches of blur and displace add up along the list, read from the last filter to the first. A
 * perspective warp reads the box of its source vertices. Never more than half the document: that
 * is the farthest a perspective warp is known to pull content from.
 */
export function filterMargin(layer: Layer, canvas: { width: number; height: number }): number {
  const cap = Math.ceil(Math.max(canvas.width, canvas.height) / 2);
  let need = 0;
  let margin = 0;
  for (const filter of filterSteps(layer).toReversed()) {
    if (filter.type === "gaussian blur") {
      const sigma = filter.filter.radius.value;
      if (sigma > 0) need += Math.ceil(sigma * 3);
    } else if (filter.type === "displace") {
      const { horizontalScale, verticalScale } = filter.filter;
      need += Math.max(displaceReach(horizontalScale), displaceReach(verticalScale));
    } else if (filter.type === "perspective warp") {
      const xs = filter.filter.vertices.map((v) => v.x.value);
      const ys = filter.filter.vertices.map((v) => v.y.value);
      const overhang = Math.max(
        0,
        -Math.min(...xs),
        -Math.min(...ys),
        Math.max(...xs) - canvas.width,
        Math.max(...ys) - canvas.height,
      );
      need = Math.ceil(overhang);
    }
    margin = Math.max(margin, need);
  }
  return Math.min(margin, cap);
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
  const limit = marginBounds(canvas, margin);
  let result = pixels;
  for (const filter of filterSteps(layer)) {
    if (filter.type === "gaussian blur") {
      // Photoshop's radius is the standard deviation, not half of it: see docs/fidelity.md.
      result = blur(result, filter.filter.radius.value, limit);
    } else if (filter.type === "perspective warp") {
      result = perspectiveWarp(result, filter.filter, limit);
    } else if (filter.type === "displace") {
      result = displace(result, filter.filter, canvas, limit);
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
  const data = premultiply(image, width, height, bounds.left - left, bounds.top - top);
  gaussianBlur(data, width, height, sigma);
  const out = unpremultiply(data);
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

/** Corners at least this wide (degrees, in the source) are seams or edges, not notches. See docs/fidelity.md. */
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
 * Photoshop draws it through a smooth, tessellated fill that is not identified yet (docs/fidelity.md).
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

/**
 * The displace filter: each pixel reads the layer at an offset set by the map under it. The map
 * is stretched over the canvas, 128 leaves a pixel in place, and a scale of 100% moves it by up
 * to 128 px, the red channel horizontally and the green one vertically. See docs/fidelity.md.
 */
function displace(
  pixels: SmartObjectPixels,
  { map, horizontalScale, verticalScale }: Displacement,
  canvas: { width: number; height: number },
  limit: Bounds,
): SmartObjectPixels {
  const { bounds, image } = pixels;
  if (image.width === 0 || image.height === 0) return pixels;
  const left = Math.max(limit.left, bounds.left - displaceReach(horizontalScale));
  const top = Math.max(limit.top, bounds.top - displaceReach(verticalScale));
  const right = Math.min(limit.right, bounds.right + displaceReach(horizontalScale));
  const bottom = Math.min(limit.bottom, bounds.bottom + displaceReach(verticalScale));
  const width = right - left;
  const height = bottom - top;
  const layer = premultiply(image, image.width, image.height);
  // Premultiplied channel `c` of a layer pixel; outside the layer is transparent.
  const texel = (x: number, y: number, c: number): number =>
    x < 0 || y < 0 || x >= image.width || y >= image.height
      ? 0
      : layer[(y * image.width + x) * 4 + c]!;
  const mapAt = (position: number, extent: number, size: number) =>
    Math.min(size - 1, Math.max(0, Math.floor(((position + 0.5) / extent) * size)));
  const premultiplied = new Float32Array(width * height * 4);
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
      const o = (y * width + x) * 4;
      for (let c = 0; c < 4; c++) {
        premultiplied[o + c] =
          texel(x0, y0, c) * (1 - fx) * (1 - fy) +
          texel(x0 + 1, y0, c) * fx * (1 - fy) +
          texel(x0, y0 + 1, c) * (1 - fx) * fy +
          texel(x0 + 1, y0 + 1, c) * fx * fy;
      }
    }
  }
  return {
    bounds: { left, top, right, bottom },
    image: { width, height, data: unpremultiply(premultiplied) },
  };
}
