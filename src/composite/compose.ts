import type { BlendMode, PixelData } from "ag-psd";
import { layerImage, previewImage } from "../psd/pixels.ts";
import type { Layer, PsdDocument } from "../psd/model.ts";
import { BAND_ROWS, storeBand } from "../raster/buffer.ts";
import type { Band, Raster } from "../raster/buffer.ts";
import { blendFunction, blendRow } from "./blend.ts";
import { applyMask, buildMask } from "./mask.ts";
import type { MaskPlane } from "./mask.ts";

/**
 * Fills `row` (straight RGBA floats, one pixel per 4 values) for document row `y`.
 * Returns the column range `[xa, xb)` that holds pixels, or `undefined` for an empty row.
 */
type RowSource = (y: number, row: Float32Array) => readonly [xa: number, xb: number] | undefined;

interface DrawOptions {
  mode?: BlendMode;
  opacity?: number;
  /** Paint only where the backdrop is, keeping its alpha (clipped layers). */
  atop?: boolean;
  /** Extra coverage multiplied into the layer alpha (clipping without grouping). */
  clip?: Band;
  /** Compose a group on its own even when it is pass-through. */
  isolate?: boolean;
}

interface Context {
  width: number;
  masks: Map<Layer, MaskPlane | undefined>;
  free: Float32Array[];
}

/** Composes the document strip by strip, so memory does not grow with the image height. */
export function composeBands(doc: PsdDocument, onBand: (band: Band) => void): void {
  if (doc.bitsPerChannel !== 8) {
    throw new Error(`Cannot render a ${doc.bitsPerChannel}-bit document: only 8-bit is supported`);
  }
  const ctx: Context = { width: doc.width, masks: new Map(), free: [] };
  for (let y0 = 0; y0 < doc.height; y0 += BAND_ROWS) {
    const canvas = acquire(ctx, y0, Math.min(BAND_ROWS, doc.height - y0));
    if (doc.layers.length === 0) paintPreview(canvas, previewImage(doc));
    else composeLayers(ctx, doc.layers, canvas);
    onBand(canvas);
    release(ctx, canvas);
  }
}

export function renderDocument(doc: PsdDocument): Raster {
  const raster: Raster = {
    width: doc.width,
    height: doc.height,
    data: new Uint8ClampedArray(doc.width * doc.height * 4),
  };
  composeBands(doc, (band) => storeBand(band, raster));
  return raster;
}

/** A file without layers is only its flattened image. */
function paintPreview(canvas: Band, preview: PixelData | undefined): void {
  if (!preview) return;
  const offset = canvas.y0 * canvas.width * 4;
  for (let i = 0; i < canvas.data.length; i += 4) {
    const a = preview.data[offset + i + 3]! / 255;
    for (let c = 0; c < 3; c++) canvas.data[i + c] = (preview.data[offset + i + c]! / 255) * a;
    canvas.data[i + 3] = a;
  }
}

function acquire(ctx: Context, y0: number, rows: number): Band {
  const size = ctx.width * rows * 4;
  const buffer = ctx.free.pop() ?? new Float32Array(ctx.width * BAND_ROWS * 4);
  const data = buffer.subarray(0, size).fill(0);
  return { width: ctx.width, y0, rows, data };
}

function release(ctx: Context, band: Band): void {
  ctx.free.push(
    new Float32Array(band.data.buffer, band.data.byteOffset, ctx.width * BAND_ROWS * 4),
  );
}

function maskOf(ctx: Context, layer: Layer): MaskPlane | undefined {
  if (!ctx.masks.has(layer)) ctx.masks.set(layer, buildMask(layer));
  return ctx.masks.get(layer);
}

/** `layers` is in panel order (top first). Draws them bottom to top onto `canvas`. */
function composeLayers(ctx: Context, layers: Layer[], canvas: Band): void {
  const order = layers.toReversed();
  let i = 0;
  while (i < order.length) {
    const base = order[i++]!;
    // Layers marked as clipping sit above their base and clip to its shape.
    const clipped: Layer[] = [];
    while (i < order.length && order[i]!.clipping) clipped.push(order[i++]!);
    if (!base.visible) continue;
    drawStack(
      ctx,
      base,
      clipped.filter((layer) => layer.visible),
      canvas,
    );
  }
}

function drawStack(ctx: Context, base: Layer, clipped: Layer[], canvas: Band): void {
  if (clipped.length === 0) {
    drawLayer(ctx, base, canvas, {});
    return;
  }
  // The base alone, with its mask and fill opacity but not its opacity or blend mode.
  const shape = acquire(ctx, canvas.y0, canvas.rows);
  drawLayer(ctx, base, shape, { mode: "normal", opacity: 1, isolate: true });
  if (base.blendClippedElements) {
    // The clipped layers blend onto the base, then the result blends onto the canvas with the
    // base's own mode and opacity. The base alpha is applied once, as the stack's shape.
    for (const layer of clipped) drawLayer(ctx, layer, shape, { atop: true });
    blendSource(ctx, canvas, bandSource(shape), undefined, {
      mode: base.blendMode,
      opacity: base.opacity,
    });
  } else {
    drawLayer(ctx, base, canvas, {});
    for (const layer of clipped) drawLayer(ctx, layer, canvas, { clip: shape });
  }
  release(ctx, shape);
}

function drawLayer(ctx: Context, layer: Layer, dst: Band, options: DrawOptions): void {
  const mode = options.mode ?? layer.blendMode;
  const opacity = options.opacity ?? layer.opacity;
  const mask = maskOf(ctx, layer);

  if (layer.children) {
    const isolate = options.isolate || options.atop || options.clip;
    if (mode === "pass through" && !isolate) {
      drawPassThrough(ctx, layer, dst, opacity, mask);
      return;
    }
    const group = acquire(ctx, dst.y0, dst.rows);
    composeLayers(ctx, layer.children, group);
    blendSource(ctx, dst, bandSource(group), mask, { ...options, mode, opacity });
    release(ctx, group);
    return;
  }

  const image = layerImage(layer);
  if (!image || !layer.bounds) return;
  blendSource(ctx, dst, imageSource(ctx, layer, image, layer.fillOpacity), mask, {
    ...options,
    mode,
    opacity,
  });
}

/**
 * A pass-through group draws its children straight onto the backdrop. Its opacity and mask
 * then interpolate between the backdrop before and after the children.
 */
function drawPassThrough(
  ctx: Context,
  layer: Layer,
  dst: Band,
  opacity: number,
  mask: MaskPlane | undefined,
): void {
  const children = layer.children!;
  if (opacity === 1 && !mask) {
    composeLayers(ctx, children, dst);
    return;
  }
  const before = acquire(ctx, dst.y0, dst.rows);
  before.data.set(dst.data);
  composeLayers(ctx, children, dst);
  const factor = new Float32Array(ctx.width * 4);
  for (let r = 0; r < dst.rows; r++) {
    for (let x = 0; x < ctx.width; x++) factor[x * 4 + 3] = opacity;
    if (mask) applyMask(mask, dst.y0 + r, factor, 0, ctx.width);
    const offset = r * ctx.width * 4;
    for (let x = 0; x < ctx.width; x++) {
      const f = factor[x * 4 + 3]!;
      for (let c = 0; c < 4; c++) {
        const i = offset + x * 4 + c;
        dst.data[i] = before.data[i]! + (dst.data[i]! - before.data[i]!) * f;
      }
    }
  }
  release(ctx, before);
}

function blendSource(
  ctx: Context,
  dst: Band,
  source: RowSource,
  mask: MaskPlane | undefined,
  options: DrawOptions,
): void {
  const fn = blendFunction(options.mode ?? "normal");
  const opacity = options.opacity ?? 1;
  const row = new Float32Array(ctx.width * 4);
  for (let r = 0; r < dst.rows; r++) {
    const y = dst.y0 + r;
    const span = source(y, row);
    if (!span) continue;
    const [xa, xb] = span;
    if (opacity !== 1) for (let x = xa; x < xb; x++) row[x * 4 + 3] = row[x * 4 + 3]! * opacity;
    if (mask) applyMask(mask, y, row, xa, xb);
    const offset = r * ctx.width * 4;
    if (options.clip) {
      for (let x = xa; x < xb; x++) {
        row[x * 4 + 3] = row[x * 4 + 3]! * options.clip.data[offset + x * 4 + 3]!;
      }
    }
    blendRow(dst.data, offset, row, xa, xb, fn, !!options.atop);
  }
}

function imageSource(
  ctx: Context,
  layer: Layer,
  image: { width: number; height: number; data: ArrayLike<number> },
  fillOpacity: number,
): RowSource {
  const { left, top } = layer.bounds!;
  const xa = Math.max(0, left);
  const xb = Math.min(ctx.width, left + image.width);
  const scale = fillOpacity / 255;
  return (y, row) => {
    const sy = y - top;
    if (sy < 0 || sy >= image.height || xa >= xb) return undefined;
    const base = sy * image.width * 4;
    for (let x = xa; x < xb; x++) {
      const p = base + (x - left) * 4;
      const o = x * 4;
      const a = image.data[p + 3]!;
      row[o + 3] = a * scale;
      if (a === 0) continue;
      row[o] = image.data[p]! / 255;
      row[o + 1] = image.data[p + 1]! / 255;
      row[o + 2] = image.data[p + 2]! / 255;
    }
    return [xa, xb];
  };
}

/** Reads a premultiplied band back as straight-color rows. */
function bandSource(band: Band): RowSource {
  return (y, row) => {
    const offset = (y - band.y0) * band.width * 4;
    for (let x = 0; x < band.width; x++) {
      const i = offset + x * 4;
      const a = band.data[i + 3]!;
      row[x * 4 + 3] = a;
      if (a <= 0) continue;
      row[x * 4] = band.data[i]! / a;
      row[x * 4 + 1] = band.data[i + 1]! / a;
      row[x * 4 + 2] = band.data[i + 2]! / a;
    }
    return [0, band.width];
  };
}
