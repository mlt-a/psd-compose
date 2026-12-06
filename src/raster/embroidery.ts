import { multiply, screen } from "../composite/blend.ts";
import { gaussianBlur } from "./blur.ts";
import type { Raster } from "./buffer.ts";
import { reliefShading } from "./relief.ts";

export interface EmbroideryOptions {
  /** Width of one thread, in pixels of the content. */
  thread: number;
  /** Direction of the threads, in degrees clockwise from the x axis (y down). */
  angle: number;
}

/** Stitch length in threads, and the share of it, at each end, that is darkened. */
const STITCH = 6;
const END = 0.15;
const END_DARKENING = 0.25;
const NOISE = 0.04;
const HIGHLIGHT = 0.35;
const SHADOW = 0.4;
const DROP_SHADOW = 0.35;

/** Thread width under which a stitch has no profile left, in pixels of the content. */
export const MIN_THREAD_PX = 2;

/** Most pixels of the content and its margin: a thread far wider than the content would not fit in memory. */
const MAX_PIXELS = 2 ** 27;

/** The cross-thread profile: bright in the middle of a thread, darker at its edges. */
const PROFILE = Float32Array.from(
  { length: 512 },
  (_, i) => 0.7 + 0.3 * Math.cos(Math.PI * ((i + 0.5) / 512 - 0.5)),
);

function hash(a: number, b: number): number {
  let h = Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h ^= h >>> 12;
  return (h >>> 0) / 4294967296;
}

/**
 * The content as an embroidered logo: stitched colors, a domed alpha lit from the upper left and
 * a short drop shadow to the lower right. The shape of the content is kept: the only pixels it
 * adds are those of the shadow.
 */
export function embroider(content: Raster, { thread, angle }: EmbroideryOptions): Raster {
  const { width, height } = content;
  const sigma = 1.5 * thread;
  // The blur and the shading read zeros past the content: leave room for them to fade out.
  const margin = Math.ceil(3 * sigma);
  const w = width + 2 * margin;
  const h = height + 2 * margin;
  if (w * h > MAX_PIXELS) throw new Error("the thread is too wide for the content");
  const drop = new Float32Array(w * h);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      drop[(y + margin) * w + x + margin] = content.data[(y * width + x) * 4 + 3]! / 255;
    }
  }
  const dome = drop.slice();
  const scratch = new Float32Array(w * h);
  gaussianBlur(dome, w, h, sigma, 1, scratch);
  const { highlight, shadow } = reliefShading(dome, w, h, {
    size: 2.5 * sigma,
    depth: 100,
    angle: 120,
    altitude: 30,
    soften: 0,
  });
  gaussianBlur(drop, w, h, thread, 1, scratch);
  const shadowOffset = Math.max(1, Math.round(thread / 2)) * (w + 1);

  const cos = Math.cos((angle * Math.PI) / 180);
  const sin = Math.sin((angle * Math.PI) / 180);
  const stitchLength = STITCH * thread;
  const data = new Uint8ClampedArray(width * height * 4);
  let noiseKey = NaN;
  let noiseRow = NaN;
  let noise = 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const i = (y + margin) * w + x + margin;
      const a = content.data[o + 3]! / 255;
      const under = drop[i - shadowOffset]! * DROP_SHADOW;
      const outAlpha = a + under * (1 - a);
      if (outAlpha === 0) continue;
      data[o + 3] = outAlpha * 255;
      if (a === 0) continue;
      const across = (-(x + 0.5) * sin + (y + 0.5) * cos) / thread;
      const row = Math.floor(across);
      const along =
        ((x + 0.5) * cos + (y + 0.5) * sin - (((row % 3) + 3) % 3) * (stitchLength / 3)) /
        stitchLength;
      const stitch = Math.floor(along);
      if (stitch !== noiseKey || row !== noiseRow) {
        noiseKey = stitch;
        noiseRow = row;
        noise = 1 + (hash(stitch, row) * 2 - 1) * NOISE;
      }
      const end = Math.min(along - stitch, 1 - (along - stitch));
      const tone =
        PROFILE[Math.floor((across - row) * 512)]! *
        (end < END ? 1 - END_DARKENING * (1 - end / END) : 1) *
        noise;
      const lit = highlight[i]! * HIGHLIGHT * a;
      const keep = ((1 - shadow[i]! * SHADOW * a) * a * 255) / outAlpha;
      for (let c = 0; c < 3; c++) {
        data[o + c] = multiply(screen((content.data[o + c]! / 255) * tone, lit), keep);
      }
    }
  }
  return { width, height, data };
}
