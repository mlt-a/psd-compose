import type { Raster } from "./buffer.ts";

/** One resolution of a texture: premultiplied RGBA, values 0..1. */
interface Level {
  width: number;
  height: number;
  data: Float32Array;
}

/** A texture and its box-filtered reductions, down to one pixel. */
export interface Pyramid {
  levels: Level[];
}

export function buildPyramid(raster: Raster): Pyramid {
  const first = new Float32Array(raster.width * raster.height * 4);
  for (let i = 0; i < first.length; i += 4) {
    const a = raster.data[i + 3]! / 255;
    first[i] = (raster.data[i]! / 255) * a;
    first[i + 1] = (raster.data[i + 1]! / 255) * a;
    first[i + 2] = (raster.data[i + 2]! / 255) * a;
    first[i + 3] = a;
  }
  const levels: Level[] = [{ width: raster.width, height: raster.height, data: first }];
  let last = levels[0]!;
  while (last.width > 1 || last.height > 1) {
    last = reduce(last);
    levels.push(last);
  }
  return { levels };
}

/** Halves a level. An odd last row or column is averaged with itself. */
function reduce(src: Level): Level {
  const width = Math.max(1, (src.width + 1) >> 1);
  const height = Math.max(1, (src.height + 1) >> 1);
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const y0 = Math.min(2 * y, src.height - 1);
    const y1 = Math.min(2 * y + 1, src.height - 1);
    for (let x = 0; x < width; x++) {
      const x0 = Math.min(2 * x, src.width - 1);
      const x1 = Math.min(2 * x + 1, src.width - 1);
      const a = (y0 * src.width + x0) * 4;
      const b = (y0 * src.width + x1) * 4;
      const c = (y1 * src.width + x0) * 4;
      const d = (y1 * src.width + x1) * 4;
      const o = (y * width + x) * 4;
      for (let k = 0; k < 4; k++) {
        data[o + k] =
          (src.data[a + k]! + src.data[b + k]! + src.data[c + k]! + src.data[d + k]!) / 4;
      }
    }
  }
  return { width, height, data };
}

/** Catmull-Rom weights of the four taps around a position, `t` being the fraction from tap 1. */
function cubicWeights(t: number, out: Float64Array): void {
  const t2 = t * t;
  const t3 = t2 * t;
  out[0] = -0.5 * t3 + t2 - 0.5 * t;
  out[1] = 1.5 * t3 - 2.5 * t2 + 1;
  out[2] = -1.5 * t3 + 2 * t2 + 0.5 * t;
  out[3] = 0.5 * t3 - 0.5 * t2;
}

const wx = new Float64Array(4);
const wy = new Float64Array(4);

/**
 * Adds a bicubic (Catmull-Rom) sample of `level` at (`x`, `y`) to `out`, times `weight`.
 * Coordinates are in pixels of that level, pixel centers at half integers, edges clamped.
 * The result is clamped to a valid premultiplied color: the kernel overshoots at edges.
 */
function addBicubic(
  level: Level,
  x: number,
  y: number,
  weight: number,
  out: Float32Array | Float64Array,
): void {
  const { width, height, data } = level;
  const fx = x - 0.5;
  const fy = y - 0.5;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  cubicWeights(fx - ix, wx);
  cubicWeights(fy - iy, wy);
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;
  for (let j = 0; j < 4; j++) {
    const row = Math.min(Math.max(iy + j - 1, 0), height - 1) * width;
    for (let i = 0; i < 4; i++) {
      const p = (row + Math.min(Math.max(ix + i - 1, 0), width - 1)) * 4;
      const w = wy[j]! * wx[i]!;
      r += data[p]! * w;
      g += data[p + 1]! * w;
      b += data[p + 2]! * w;
      a += data[p + 3]! * w;
    }
  }
  a = Math.min(1, Math.max(0, a));
  out[0]! += Math.min(a, Math.max(0, r)) * weight;
  out[1]! += Math.min(a, Math.max(0, g)) * weight;
  out[2]! += Math.min(a, Math.max(0, b)) * weight;
  out[3]! += a * weight;
}

/**
 * Sample at (`x`, `y`) in pixels of the full-size texture. `lod` is the mip level, so
 * a minified texture is read from a reduced level instead of skipping texels. Writes `out`.
 */
export function samplePyramid(
  pyramid: Pyramid,
  x: number,
  y: number,
  lod: number,
  out: Float32Array | Float64Array,
): void {
  out[0] = out[1] = out[2] = out[3] = 0;
  const top = pyramid.levels.length - 1;
  const clamped = Math.min(Math.max(lod, 0), top);
  const low = Math.floor(clamped);
  const frac = clamped - low;
  const scaleLow = 2 ** -low;
  addBicubic(pyramid.levels[low]!, x * scaleLow, y * scaleLow, 1 - frac, out);
  if (frac > 0) {
    const scaleHigh = scaleLow / 2;
    addBicubic(pyramid.levels[low + 1]!, x * scaleHigh, y * scaleHigh, frac, out);
  }
}
