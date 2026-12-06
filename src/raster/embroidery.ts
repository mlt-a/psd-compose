import { blurPlanes } from "./blur.ts";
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

/** A number in 0..1 from two integers, the same every time. */
function hash(a: number, b: number): number {
  let h = Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h ^= h >>> 12;
  return (h >>> 0) / 4294967296;
}

/**
 * The content as an embroidered logo: its colors are modulated by rows of stitches, laid in
 * bricks, and its alpha is domed (a light from the upper left shades the slopes of its blurred
 * alpha) over a short drop shadow to the lower right. The shape of the content is kept: the only
 * pixels it adds are those of the shadow.
 */
export function embroider(content: Raster, { thread, angle }: EmbroideryOptions): Raster {
  const { width, height } = content;
  const sigma = 1.5 * thread;
  // The blur and the shading read zeros past the content: leave room for them to fade out.
  const margin = Math.ceil(3 * sigma);
  const w = width + 2 * margin;
  const h = height + 2 * margin;
  const alpha = new Float32Array(w * h);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      alpha[(y + margin) * w + x + margin] = content.data[(y * width + x) * 4 + 3]! / 255;
    }
  }
  const dome = alpha.slice();
  blurPlanes([dome], w, h, sigma);
  const { highlight, shadow } = reliefShading(dome, w, h, {
    size: 2.5 * sigma,
    depth: 100,
    angle: 120,
    altitude: 30,
    soften: 0,
  });
  const drop = alpha;
  blurPlanes([drop], w, h, thread);
  const shift = Math.round(thread / 2);

  const cos = Math.cos((angle * Math.PI) / 180);
  const sin = Math.sin((angle * Math.PI) / 180);
  const length = STITCH * thread;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const i = (y + margin) * w + x + margin;
      const a = content.data[o + 3]! / 255;
      const across = (-(x + 0.5) * sin + (y + 0.5) * cos) / thread;
      const row = Math.floor(across);
      const along =
        ((x + 0.5) * cos + (y + 0.5) * sin - (((row % 3) + 3) % 3) * (length / 3)) / length;
      const stitch = Math.floor(along);
      const end = Math.min(along - stitch, 1 - (along - stitch));
      const profile = 0.7 + 0.3 * Math.cos(Math.PI * (across - row - 0.5));
      const tone =
        profile *
        (end < END ? 1 - END_DARKENING * (1 - end / END) : 1) *
        (1 + (hash(stitch, row) * 2 - 1) * NOISE);
      const lit = highlight[i]! * HIGHLIGHT * a;
      const dark = 1 - shadow[i]! * SHADOW * a;
      const under = drop[i - shift * (w + 1)]! * DROP_SHADOW;
      const outAlpha = a + under * (1 - a);
      if (outAlpha === 0) continue;
      for (let c = 0; c < 3; c++) {
        const base = (content.data[o + c]! / 255) * tone;
        data[o + c] = ((base + (1 - base) * lit) * dark * a * 255) / outAlpha;
      }
      data[o + 3] = outAlpha * 255;
    }
  }
  return { width, height, data };
}
