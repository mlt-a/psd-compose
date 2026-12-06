import type { BlendMode, PixelData } from "ag-psd";
import { bevelData, layerImage, previewImage } from "../psd/pixels.ts";
import { addWarningOnce, createWarning, isHexColor } from "../psd/model.ts";
import type { Bounds, Layer, PsdDocument } from "../psd/model.ts";
import { BAND_ROWS, storeBand } from "../raster/buffer.ts";
import { renderSmartObject, unrenderable } from "../smart-object/render.ts";
import type { Band, Raster } from "../raster/buffer.ts";
import { blendFunction, blendRow } from "./blend.ts";
import { adjustmentOf } from "./adjust.ts";
import { bevelPasses } from "./bevel.ts";
import type { RowAdjustment } from "./adjust.ts";
import { patternOverlayOf } from "./effects.ts";
import type { RowEffect } from "./effects.ts";
import { applyMask, buildMask } from "./mask.ts";
import type { MaskPlane } from "./mask.ts";
import { buildVectorMask } from "./vector-mask.ts";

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

export interface ComposeOptions {
  /** Draw smart objects from the pixels Photoshop stored, not from their recomputed render. */
  storedPixels?: boolean;
  /** Document rows `[from, to)` to compose: bands that do not overlap them are skipped, left empty. */
  rows?: readonly [from: number, to: number];
}

interface Context {
  doc: PsdDocument;
  storedPixels: boolean;
  width: number;
  masks: Map<Layer, MaskPlane[]>;
  free: Float32Array[];
}

function makeContext(doc: PsdDocument, storedPixels = false): Context {
  return { doc, storedPixels, width: doc.width, masks: new Map(), free: [] };
}

/** Composes the document strip by strip, so memory does not grow with the image height. */
export function composeBands(
  doc: PsdDocument,
  onBand: (band: Band) => void,
  options: ComposeOptions = {},
): void {
  if (doc.bitsPerChannel !== 8) {
    throw new Error(`Cannot render a ${doc.bitsPerChannel}-bit document: only 8-bit is supported`);
  }
  drawBands(
    doc,
    (ctx, canvas) => {
      if (doc.layers.length === 0) paintPreview(canvas, previewImage(doc));
      else composeLayers(ctx, doc.layers, canvas);
    },
    onBand,
    options,
  );
}

/** Draws each strip of the canvas with `draw`, then hands it to `onBand`. */
function drawBands(
  doc: PsdDocument,
  draw: (ctx: Context, canvas: Band) => void,
  onBand: (band: Band) => void,
  options: ComposeOptions,
): void {
  const ctx = makeContext(doc, options.storedPixels);
  for (let y0 = 0; y0 < doc.height; y0 += BAND_ROWS) {
    if (skipBand(options, y0, doc.height)) continue;
    const canvas = acquire(ctx, y0, Math.min(BAND_ROWS, doc.height - y0));
    draw(ctx, canvas);
    onBand(canvas);
    release(ctx, canvas);
  }
}

function skipBand({ rows }: ComposeOptions, y0: number, height: number): boolean {
  return !!rows && (y0 + BAND_ROWS <= rows[0] || y0 >= rows[1] || y0 >= height);
}

export function renderDocument(doc: PsdDocument, options: ComposeOptions = {}): Raster {
  const raster: Raster = {
    width: doc.width,
    height: doc.height,
    data: new Uint8ClampedArray(doc.width * doc.height * 4),
  };
  composeBands(doc, (band) => storeBand(band, raster), options);
  return raster;
}

/**
 * One layer drawn alone on a transparent canvas: with its own masks and fill opacity, in normal
 * mode at full opacity, whether it is visible or not, without its effects. A group is composed
 * from its children.
 */
export function renderLayer(doc: PsdDocument, layer: Layer): Raster {
  const raster: Raster = {
    width: doc.width,
    height: doc.height,
    data: new Uint8ClampedArray(doc.width * doc.height * 4),
  };
  drawBands(
    doc,
    (ctx, canvas) => drawLayer(ctx, layer, canvas, { mode: "normal", opacity: 1, isolate: true }),
    (band) => storeBand(band, raster),
    {},
  );
  return raster;
}

/**
 * Where `layer` shows, strip by strip: its own alpha (stored or rendered), its masks, its fill
 * opacity, and the alpha of its clipping base when it is clipped, then the same masks and clipping
 * base of each group above it. Not any opacity or blend mode.
 * `coverage` holds `width * rows` values in 0..1, row after row from `y0`. Nothing is reported
 * for a layer that is hidden (itself, a parent or a base), a group or an adjustment.
 */
export function layerCoverage(
  doc: PsdDocument,
  layer: Layer,
  onBand: (coverage: Float32Array, y0: number, rows: number) => void,
  options: ComposeOptions = {},
): void {
  const placement = locate(doc.layers, layer, [], true);
  if (!placement?.visible || layer.children || adjustmentOf(layer)) return;
  // The layer then each group above it, innermost first: each one's base shape when clipped.
  const chain = [{ layer, siblings: placement.siblings }, ...placement.ancestors.toReversed()];
  const bases: Layer[] = [];
  for (const link of chain) {
    if (!link.layer.clipping) continue;
    const base = link.siblings
      .slice(link.siblings.indexOf(link.layer) + 1)
      .find((l) => !l.clipping);
    if (!base?.visible) return;
    bases.push(base);
  }
  const ctx = makeContext(doc, options.storedPixels);
  const source = layerSource(ctx, layer);
  if (!source) return;
  const masks = chain.flatMap((link) => maskOf(ctx, link.layer));
  const row = new Float32Array(doc.width * 4);
  for (let y0 = 0; y0 < doc.height; y0 += BAND_ROWS) {
    if (skipBand(options, y0, doc.height)) continue;
    const rows = Math.min(BAND_ROWS, doc.height - y0);
    const shapes = bases.map((base) => {
      const shape = acquire(ctx, y0, rows);
      drawLayer(ctx, base, shape, { mode: "normal", opacity: 1, isolate: true });
      return shape;
    });
    const coverage = new Float32Array(doc.width * rows);
    for (let r = 0; r < rows; r++) {
      const span = source(y0 + r, row);
      if (!span) continue;
      const [xa, xb] = span;
      for (const plane of masks) applyMask(plane, y0 + r, row, xa, xb);
      for (let x = xa; x < xb; x++) {
        let w = row[x * 4 + 3]!;
        for (const shape of shapes) w *= shape.data[(r * doc.width + x) * 4 + 3]!;
        coverage[r * doc.width + x] = w;
      }
    }
    for (const shape of shapes) release(ctx, shape);
    onBand(coverage, y0, rows);
  }
}

/** Where `target` sits: its sibling list, the groups above it (outermost first), and visibility. */
function locate(
  layers: Layer[],
  target: Layer,
  ancestors: { layer: Layer; siblings: Layer[] }[],
  visible: boolean,
): { siblings: Layer[]; ancestors: typeof ancestors; visible: boolean } | undefined {
  if (layers.includes(target)) {
    return { siblings: layers, ancestors, visible: visible && target.visible };
  }
  for (const layer of layers) {
    const found =
      layer.children &&
      locate(
        layer.children,
        target,
        [...ancestors, { layer, siblings: layers }],
        visible && layer.visible,
      );
    if (found) return found;
  }
  return undefined;
}

/**
 * Mean color (floats 0..255) of the final render `raster` weighted by the coverage of `layers`
 * together, see `layerCoverage`. `undefined` when they show nowhere. With `options.rows`, the
 * raster only needs those rows. With `options.moved` (see `movedPixels`), a pixel that is 0 there
 * weighs nothing.
 */
export function composedAverage(
  doc: PsdDocument,
  raster: Raster,
  layers: Layer | Layer[],
  options: ComposeOptions & { moved?: Uint8Array } = {},
): [number, number, number] | undefined {
  const sum = [0, 0, 0];
  let weight = 0;
  for (const layer of Array.isArray(layers) ? layers : [layers]) {
    layerCoverage(
      doc,
      layer,
      (coverage, y0) => {
        for (let i = 0; i < coverage.length; i++) {
          const w = coverage[i]!;
          if (w === 0 || options.moved?.[y0 * doc.width + i] === 0) continue;
          const p = (y0 * doc.width + i) * 4;
          for (let c = 0; c < 3; c++) sum[c] = sum[c]! + raster.data[p + c]! * w;
          weight += w;
        }
      },
      options,
    );
  }
  return weight === 0 ? undefined : [sum[0]! / weight, sum[1]! / weight, sum[2]! / weight];
}

/**
 * One byte per pixel, 1 where a channel of `a` and `b` differs by more than one level. Two
 * renders that differ only by one source tell which pixels that source reaches: a pixel hidden
 * by an opaque layer above never changes.
 */
export function movedPixels(a: Raster, b: Raster): Uint8Array {
  const moved = new Uint8Array(a.width * a.height);
  for (let i = 0; i < moved.length; i++) {
    const p = i * 4;
    for (let c = 0; c < 4; c++) {
      if (Math.abs(a.data[p + c]! - b.data[p + c]!) > 1) {
        moved[i] = 1;
        break;
      }
    }
  }
  return moved;
}

/** The document rows `[from, to)` where any of `layers` has coverage, or `undefined` for none. */
export function coverageRows(
  doc: PsdDocument,
  layers: Layer[],
  options: ComposeOptions = {},
): [from: number, to: number] | undefined {
  let from = Infinity;
  let to = -Infinity;
  for (const layer of layers) {
    layerCoverage(
      doc,
      layer,
      (coverage, y0, rows) => {
        for (let r = 0; r < rows; r++) {
          const line = coverage.subarray(r * doc.width, (r + 1) * doc.width);
          if (!line.some((w) => w > 0)) continue;
          from = Math.min(from, y0 + r);
          to = Math.max(to, y0 + r + 1);
        }
      },
      options,
    );
  }
  return from < to ? [from, to] : undefined;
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

/** The pixel mask and the vector mask of a layer, both multiplied into its alpha. */
function maskOf(ctx: Context, layer: Layer): MaskPlane[] {
  let planes = ctx.masks.get(layer);
  if (!planes) {
    // A shape layer's stored pixels already carry its vector mask, antialiasing included.
    const stored = layer.kind === "fill" && layerImage(layer);
    const vector = stored ? undefined : buildVectorMask(layer, ctx.doc.width, ctx.doc.height);
    planes = [buildMask(layer), vector].filter((plane) => plane !== undefined);
    ctx.masks.set(layer, planes);
  }
  return planes;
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
    drawShown(ctx, base, canvas, {});
    return;
  }
  // The base alone, with its mask and fill opacity but not its opacity, blend mode or effects.
  const shape = acquire(ctx, canvas.y0, canvas.rows);
  drawLayer(ctx, base, shape, { mode: "normal", opacity: 1, isolate: true });
  if (base.blendClippedElements) {
    // The clipped layers blend onto the base, then the result blends onto the canvas with the
    // base's own mode and opacity. The base alpha is applied once, as the stack's shape. The
    // base's effects then land over the whole stack.
    for (const layer of clipped) drawShown(ctx, layer, shape, { atop: true });
    blendSource(ctx, canvas, bandSource(shape), [], {
      mode: base.blendMode,
      opacity: base.opacity,
    });
    drawEffects(ctx, base, canvas, {});
  } else {
    drawShown(ctx, base, canvas, {});
    for (const layer of clipped) drawShown(ctx, layer, canvas, { clip: shape });
  }
  release(ctx, shape);
}

/** A layer as the document shows it: the layer, then its effects over it. */
function drawShown(ctx: Context, layer: Layer, dst: Band, options: DrawOptions): void {
  drawLayer(ctx, layer, dst, options);
  drawEffects(ctx, layer, dst, options);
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

  const adjust = adjustmentOf(layer);
  const source = adjust ? adjustSource(dst, adjust) : layerSource(ctx, layer);
  if (!source) return;
  // An adjustment recolors the backdrop in place: its result only lands where the backdrop is.
  blendSource(ctx, dst, source, mask, {
    ...options,
    mode,
    opacity,
    atop: options.atop || !!adjust,
  });
}

/**
 * The bevel of a layer, over the layer as `drawLayer` drew it with `options`: each plane with its
 * own blend mode, under the layer's mask and opacity but not its fill opacity. Groups and
 * adjustments have none.
 */
function drawEffects(ctx: Context, layer: Layer, dst: Band, options: DrawOptions): void {
  if (!bevelData(layer) || layer.children || adjustmentOf(layer)) return;
  const pixels = layerPixels(ctx, layer);
  if (!pixels) {
    // The relief is drawn from the layer's own pixels: a color fill or a recolored shape has none.
    if (layer.kind === "fill") {
      const feature = "bevel and emboss without pixels";
      addWarningOnce(ctx.doc, createWarning("effect", "unsupported", feature, layer));
    }
    return;
  }
  const mask = maskOf(ctx, layer);
  const opacity = options.opacity ?? layer.opacity;
  for (const pass of bevelPasses(ctx.doc, layer, pixels.image, pixels.bounds)) {
    blendSource(ctx, dst, pass.source, mask, { ...options, opacity, mode: pass.mode });
  }
}

/**
 * The recomputed pixels of a smart object, or `undefined` to draw its stored pixels. The reader
 * already warned about an unrenderable layer; a content that fails here is warned about now.
 */
function smartObjectPixels(ctx: Context, layer: Layer) {
  if (ctx.storedPixels || unrenderable(layer)) return undefined;
  const render = renderSmartObject(ctx.doc, layer, renderDocument);
  if ("pixels" in render) return render.pixels;
  addWarningOnce(
    ctx.doc,
    createWarning("smart-object", "stored", "smart object content", layer, render.reason),
  );
  return undefined;
}

/** The pixels a layer is drawn from: a smart object's recomputed render, or the stored ones. */
function layerPixels(ctx: Context, layer: Layer) {
  const rendered = layer.smartObject && smartObjectPixels(ctx, layer);
  const image = rendered ? rendered.image : layerImage(layer);
  const bounds = rendered ? rendered.bounds : layer.bounds;
  return image && bounds ? { image, bounds } : undefined;
}

function layerSource(ctx: Context, layer: Layer): RowSource | undefined {
  const pixels = layerPixels(ctx, layer);
  if (pixels) {
    const effect = patternOverlayOf(ctx.doc, layer);
    return imageSource(ctx, pixels.bounds, pixels.image, layer.fillOpacity, effect);
  }
  const color = layer.kind === "fill" ? layer.fill?.color : undefined;
  // The reader writes "unknown" for a color that is not RGB.
  return color && isHexColor(color) ? colorSource(ctx, color, layer.fillOpacity) : undefined;
}

/** A fill layer without stored pixels: its color over the whole document. */
function colorSource(ctx: Context, hex: string, fillOpacity: number): RowSource {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  return (_y, row) => {
    for (let x = 0; x < ctx.width; x++) {
      const o = x * 4;
      row[o] = r!;
      row[o + 1] = g!;
      row[o + 2] = b!;
      row[o + 3] = fillOpacity;
    }
    return [0, ctx.width];
  };
}

/** Reads the backdrop as straight colors, adjusted. Its alpha is not used by `atop`. */
function adjustSource(backdrop: Band, adjust: RowAdjustment): RowSource {
  const source = bandSource(backdrop);
  return (y, row) => {
    const span = source(y, row);
    if (!span) return undefined;
    adjust(row, span[0], span[1]);
    // Full coverage: the layer opacity and mask decide how much of the adjustment shows.
    for (let x = span[0]; x < span[1]; x++) row[x * 4 + 3] = 1;
    return span;
  };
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
  mask: MaskPlane[],
): void {
  const children = layer.children!;
  if (opacity === 1 && mask.length === 0) {
    composeLayers(ctx, children, dst);
    return;
  }
  const before = acquire(ctx, dst.y0, dst.rows);
  before.data.set(dst.data);
  composeLayers(ctx, children, dst);
  const factor = new Float32Array(ctx.width * 4);
  for (let r = 0; r < dst.rows; r++) {
    for (let x = 0; x < ctx.width; x++) factor[x * 4 + 3] = opacity;
    for (const plane of mask) applyMask(plane, dst.y0 + r, factor, 0, ctx.width);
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
  mask: MaskPlane[],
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
    for (const plane of mask) applyMask(plane, y, row, xa, xb);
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
  bounds: Bounds,
  image: { width: number; height: number; data: ArrayLike<number> },
  fillOpacity: number,
  effect?: RowEffect,
): RowSource {
  const { left, top } = bounds;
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
    effect?.(y, row, xa, xb);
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
