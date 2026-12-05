import type { BezierPath } from "ag-psd";
import { vectorMaskData } from "../psd/pixels.ts";
import type { Layer } from "../psd/model.ts";
import type { MaskPlane } from "./mask.ts";

/** Vertical samples per pixel row. Horizontal coverage is exact. */
const SUBSAMPLES = 16;
const IDENTITY = Float32Array.from({ length: 256 }, (_, v) => v / 255);

type Point = readonly [x: number, y: number];

/**
 * Rasterizes the layer's vector mask paths (document pixels) into a mask plane covering their
 * bounding box, clamped to the document. `undefined` when the layer has no enabled vector mask.
 */
export function buildVectorMask(
  layer: Layer,
  width: number,
  height: number,
): MaskPlane | undefined {
  const data = vectorMaskData(layer);
  if (!data) return undefined;
  const closed = data.paths.filter((p) => !p.open && p.knots.length >= 2);
  const outlines = closed.map(flatten);
  // Past the paths the mask keeps its starting fill, flipped by `invert`.
  const start = data.fillStartsWithAllPixels ? 1 : 0;
  const outside = (data.invert ? 1 - start : start) * 255;
  const empty: MaskPlane = {
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    data: [],
    stride: 1,
    lut: IDENTITY,
    outside,
  };
  if (outlines.length === 0) return empty;

  const points = outlines.flat();
  // Loops, not `Math.min(...xs)`: a detailed path flattens to more points than a call accepts.
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  const left = Math.max(0, Math.floor(minX));
  const top = Math.max(0, Math.floor(minY));
  const w = Math.min(width, Math.ceil(maxX)) - left;
  const h = Math.min(height, Math.ceil(maxY)) - top;
  if (w <= 0 || h <= 0) return empty;

  const coverage = new Float32Array(w * h).fill(start);
  outlines.forEach((outline, i) => {
    const plane = fillOutline(outline, left, top, w, h);
    // The first path adds to the empty mask whatever operation it carries.
    const operation = i === 0 && !start ? "combine" : closed[i]!.operation;
    combine(coverage, plane, operation);
  });

  const values = new Uint8Array(w * h);
  for (let i = 0; i < values.length; i++) {
    const v = Math.min(1, Math.max(0, coverage[i]!));
    values[i] = Math.round((data.invert ? 1 - v : v) * 255);
  }
  return { left, top, width: w, height: h, data: values, stride: 1, lut: IDENTITY, outside };
}

function combine(acc: Float32Array, plane: Float32Array, operation: BezierPath["operation"]) {
  for (let i = 0; i < acc.length; i++) {
    const a = acc[i]!;
    const b = plane[i]!;
    acc[i] =
      operation === "subtract"
        ? a * (1 - b)
        : operation === "intersect"
          ? a * b
          : operation === "exclude"
            ? a + b - 2 * a * b
            : a + b - a * b;
  }
}

/** Anchors and handles: a knot is `[inX, inY, x, y, outX, outY]`. Returns a closed polyline. */
function flatten(path: BezierPath): Point[] {
  const { knots } = path;
  const out: Point[] = [];
  for (let i = 0; i < knots.length; i++) {
    const a = knots[i]!.points;
    const b = knots[(i + 1) % knots.length]!.points;
    const p0: Point = [a[2]!, a[3]!];
    const p1: Point = [a[4]!, a[5]!];
    const p2: Point = [b[0]!, b[1]!];
    const p3: Point = [b[2]!, b[3]!];
    const straight = p0[0] === p1[0] && p0[1] === p1[1] && p2[0] === p3[0] && p2[1] === p3[1];
    const length =
      Math.hypot(p3[0] - p0[0], p3[1] - p0[1]) + Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    const steps = straight ? 1 : Math.min(256, Math.max(8, Math.ceil(length / 2)));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const u = 1 - t;
      out.push([
        u ** 3 * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t ** 3 * p3[0],
        u ** 3 * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t ** 3 * p3[1],
      ]);
    }
  }
  return out;
}

/** Non-zero winding fill of a closed polyline into a coverage plane (0..1 per pixel). */
function fillOutline(poly: Point[], left: number, top: number, w: number, h: number): Float32Array {
  const plane = new Float32Array(w * h);
  const edges = poly
    .map((p, i) => [p, poly[(i + 1) % poly.length]!] as const)
    .filter(([a, b]) => a[1] !== b[1])
    .map(([a, b]) => ({
      x0: a[0] - left,
      y0: a[1] - top,
      x1: b[0] - left,
      y1: b[1] - top,
      lo: Math.min(a[1], b[1]) - top,
      hi: Math.max(a[1], b[1]) - top,
      dir: b[1] > a[1] ? 1 : -1,
    }))
    .sort((a, b) => a.lo - b.lo);
  // Sample positions only grow, so one pass keeps the edges that cross the current sample.
  let next = 0;
  let active: typeof edges = [];
  const weight = 1 / SUBSAMPLES;
  const diff = new Float32Array(w + 2);
  for (let y = 0; y < h; y++) {
    diff.fill(0);
    let touched = false;
    for (let s = 0; s < SUBSAMPLES; s++) {
      const sy = y + (s + 0.5) * weight;
      while (next < edges.length && edges[next]!.lo <= sy) active.push(edges[next++]!);
      active = active.filter((e) => e.hi > sy);
      const crossings: { x: number; dir: number }[] = [];
      for (const e of active) {
        crossings.push({ x: e.x0 + ((sy - e.y0) / (e.y1 - e.y0)) * (e.x1 - e.x0), dir: e.dir });
      }
      crossings.sort((a, b) => a.x - b.x);
      let winding = 0;
      for (let i = 0; i < crossings.length - 1; i++) {
        winding += crossings[i]!.dir;
        if (winding !== 0) {
          addSpan(diff, plane, y * w, w, crossings[i]!.x, crossings[i + 1]!.x, weight);
          touched = true;
        }
      }
    }
    if (!touched) continue;
    let run = 0;
    for (let x = 0; x < w; x++) {
      run += diff[x]!;
      plane[y * w + x] = plane[y * w + x]! + run;
    }
  }
  return plane;
}

/**
 * Adds `weight` times the coverage of the span `[xa, xb)` to row `base`. The partial pixels at
 * both ends go straight to the plane, the whole pixels in between go through `diff`.
 */
function addSpan(
  diff: Float32Array,
  plane: Float32Array,
  base: number,
  w: number,
  xa: number,
  xb: number,
  weight: number,
) {
  const a = Math.max(0, xa);
  const b = Math.min(w, xb);
  if (b <= a) return;
  const ia = Math.floor(a);
  const ib = Math.floor(b);
  if (ia === ib) {
    plane[base + ia] = plane[base + ia]! + (b - a) * weight;
    return;
  }
  plane[base + ia] = plane[base + ia]! + (ia + 1 - a) * weight;
  if (ib < w) plane[base + ib] = plane[base + ib]! + (b - ib) * weight;
  diff[ia + 1] = diff[ia + 1]! + weight;
  diff[ib] = diff[ib]! - weight;
}
