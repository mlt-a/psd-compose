import type { BlendMode, Color, LayerEffectBevel, PixelData } from "ag-psd";
import { toSrgb } from "../psd/color.ts";
import { bevelData } from "../psd/pixels.ts";
import type { Bounds, Layer, PsdDocument } from "../psd/model.ts";
import { blurPlanes } from "../raster/blur.ts";
import { edgeDistance } from "../raster/distance.ts";
import { reliefShading } from "../raster/relief.ts";

/** One plane of the bevel, drawn like a layer: its own color, blend mode and opacity. */
export interface BevelPass {
  mode: BlendMode;
  /** Fills `row` (straight RGBA floats) for document row `y`, as the compositor's row sources do. */
  source: (y: number, row: Float32Array) => readonly [xa: number, xb: number] | undefined;
}

type Style = NonNullable<LayerEffectBevel["style"]>;

/** Highlight and shadow over the layer image, grown by the bevel's reach on every side. */
interface Shading {
  left: number;
  top: number;
  width: number;
  height: number;
  highlight: Float32Array;
  shadow: Float32Array;
}

/**
 * Keyed on the image the layer is drawn from: a replaced smart object renders a new image, so
 * its relief is computed again. Bands are 256 rows, the relief needs the whole shape.
 */
const passes = new WeakMap<object, BevelPass[]>();

/**
 * The highlight then the shadow of the layer's bevel and emboss, or none. `image` and `bounds`
 * are the pixels the layer is drawn from: a smart object's recomputed render when there is one.
 * A value the file leaves out takes Photoshop's default.
 */
export function bevelPasses(
  doc: PsdDocument,
  layer: Layer,
  image: PixelData,
  bounds: Bounds,
): BevelPass[] {
  const bevel = bevelData(layer);
  const style = bevel?.style ?? "inner bevel";
  // The reader warns about a stroke emboss: the stroke it follows is not drawn.
  if (!bevel || style === "stroke emboss") return [];
  let cached = passes.get(image);
  if (!cached) {
    const shading = shade(doc, bevel, style, image, bounds);
    cached = [
      pass(doc, shading, shading.highlight, bevel.highlightColor, [1, 1, 1], {
        mode: bevel.highlightBlendMode ?? "screen",
        opacity: bevel.highlightOpacity ?? 0.75,
      }),
      pass(doc, shading, shading.shadow, bevel.shadowColor, [0, 0, 0], {
        mode: bevel.shadowBlendMode ?? "multiply",
        opacity: bevel.shadowOpacity ?? 0.75,
      }),
    ];
    passes.set(image, cached);
  }
  return cached;
}

function pass(
  doc: PsdDocument,
  { left, top, width, height }: Shading,
  plane: Float32Array,
  color: Color | undefined,
  fallback: [number, number, number],
  { mode, opacity }: { mode: BlendMode; opacity: number },
): BevelPass {
  const [r, g, b] = (color && toSrgb(color)) ?? fallback;
  // Per row of the plane, the document columns `[x0, x1)` that hold a value above 0.
  const spans = new Int32Array(height * 2);
  const xa = Math.max(0, left);
  const xb = Math.min(doc.width, left + width);
  for (let sy = 0; sy < height; sy++) {
    let x0 = xb;
    let x1 = xa;
    for (let x = xa; x < xb; x++) {
      if (plane[sy * width + x - left]! <= 0) continue;
      x0 = Math.min(x0, x);
      x1 = x + 1;
    }
    spans[sy * 2] = x0;
    spans[sy * 2 + 1] = x1;
  }
  return {
    mode,
    source: (y, row) => {
      const sy = y - top;
      if (sy < 0 || sy >= height) return undefined;
      const x0 = spans[sy * 2]!;
      const x1 = spans[sy * 2 + 1]!;
      if (x0 >= x1) return undefined;
      for (let x = x0; x < x1; x++) {
        const o = x * 4;
        row[o] = r;
        row[o + 1] = g;
        row[o + 2] = b;
        row[o + 3] = plane[sy * width + x - left]! * opacity;
      }
      return [x0, x1];
    },
  };
}

/**
 * The height of the surface from the distance to the layer's edge, by style, then its shading.
 * Heights run 0 to 1 over `size` pixels; only their slopes matter, so `down` negates them.
 */
function shade(
  doc: PsdDocument,
  bevel: LayerEffectBevel,
  style: Exclude<Style, "stroke emboss">,
  image: PixelData,
  bounds: Bounds,
): Shading {
  const size = Math.max(0, bevel.size?.value ?? 5);
  const soften = Math.max(0, bevel.soften?.value ?? 0);
  const smooth = (bevel.technique ?? "smooth") === "smooth";
  // The reach of the relief, plus three deviations of each blur: no visible cut at the border.
  const pad = Math.ceil(size + (smooth ? (3 * size) / 4 : 0) + 3 * soften);
  const width = image.width + 2 * pad;
  const height = image.height + 2 * pad;
  const alpha = new Float32Array(width * height);
  // A render is cut at the canvas: where the image touches it, the layer goes on past it, so the
  // cut is no edge. Those sides take their nearest pixel.
  const source = (v: number, size: number, grows: [before: boolean, after: boolean]) =>
    v < 0 ? (grows[0] ? 0 : -1) : v >= size ? (grows[1] ? size - 1 : -1) : v;
  const growsX: [boolean, boolean] = [bounds.left <= 0, bounds.left + image.width >= doc.width];
  const growsY: [boolean, boolean] = [bounds.top <= 0, bounds.top + image.height >= doc.height];
  for (let y = 0; y < height; y++) {
    const sy = source(y - pad, image.height, growsY);
    if (sy < 0) continue;
    for (let x = 0; x < width; x++) {
      const sx = source(x - pad, image.width, growsX);
      if (sx >= 0) alpha[y * width + x] = image.data[(sy * image.width + sx) * 4 + 3]! / 255;
    }
  }
  // Each style reads the distances on its own side of the edge, or on both.
  const inside = style === "outer bevel" ? undefined : edgeDistance(alpha, width, height, "inside");
  const outside =
    style === "inner bevel" ? undefined : edgeDistance(alpha, width, height, "outside");
  // Distances run between pixel centers: the edge lies half a pixel from the first pixel on
  // either side.
  const rise = (distance: number, over: number) => {
    const t = Math.min(1, Math.max(0, (distance - 0.5) / over));
    return smooth ? Math.sin((t * Math.PI) / 2) : t;
  };
  const heights = new Float32Array(width * height);
  for (let i = 0; i < heights.length; i++) {
    const inShape = alpha[i]! >= 0.5;
    let h: number;
    if (style === "outer bevel") h = inShape ? 1 : 1 - rise(outside![i]!, size);
    else if (style === "emboss") {
      h = inShape
        ? 0.5 + 0.5 * rise(inside![i]!, size / 2)
        : 0.5 - 0.5 * rise(outside![i]!, size / 2);
    } else if (style === "pillow emboss") {
      // The edge sinks on both sides. Far from it the height is 0, like the padding the blur reads.
      h = rise(inShape ? inside![i]! : outside![i]!, size) - 1;
    } else h = inShape ? rise(inside![i]!, size) : 0;
    heights[i] = bevel.direction === "down" ? -h : h;
  }
  if (smooth) blurPlanes([heights], width, height, size / 4);
  const global = bevel.useGlobalLight;
  const { highlight, shadow } = reliefShading(heights, width, height, {
    size,
    depth: (bevel.strength ?? 1) * 100,
    angle: global ? doc.globalAngle : (bevel.angle ?? 120),
    altitude: global ? doc.globalAltitude : (bevel.altitude ?? 30),
    soften,
  });
  // An inner bevel shows only on the layer, an outer one only around it.
  if (style === "inner bevel" || style === "outer bevel") {
    for (let i = 0; i < alpha.length; i++) {
      const keep = style === "inner bevel" ? alpha[i]! : 1 - alpha[i]!;
      highlight[i] = highlight[i]! * keep;
      shadow[i] = shadow[i]! * keep;
    }
  }
  return {
    left: bounds.left - pad,
    top: bounds.top - pad,
    width,
    height,
    highlight,
    shadow,
  };
}
