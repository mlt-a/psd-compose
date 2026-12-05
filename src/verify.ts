import { composeBands, renderDocument } from "./composite/compose.ts";
import type { ComposeOptions } from "./composite/compose.ts";
import { layerImage, previewImage } from "./psd/pixels.ts";
import type { Layer, PsdDocument, Warning } from "./psd/model.ts";
import { smartObjects } from "./psd/selector.ts";
import { renderSmartObject, unrenderable } from "./smart-object/render.ts";

export interface DocumentVerification {
  /** False when the file stores no usable flattened preview to compare with. */
  available: boolean;
  /** Why the comparison says little: a blank preview, or one top layer hiding all the others. */
  caveat?: string;
  /** PSNR in dB over premultiplied RGB. `null` when the render is identical. */
  psnr: number | null;
  /** Same measure after a 4x4 box average of both sides: insensitive to sub-pixel phase. */
  psnrQuarter: number | null;
  /** Largest per-channel error on the 0..255 scale. */
  maxError: number;
  /** Pixels compared: those where the render or the preview is not fully transparent. */
  pixels: number;
  /** Features the compositor does not render, with the number of layers that use each. */
  missing: { feature: string; count: number }[];
}

/**
 * Document oracle: Photoshop stored its own composite in the file. Recompose from the layers and
 * compare, on premultiplied RGB so that colors under transparency do not count.
 */
export function verifyDocument(
  doc: PsdDocument,
  options: ComposeOptions = {},
): DocumentVerification {
  const missing = missingFeatures(doc.warnings);
  if (doc.bitsPerChannel !== 8) {
    const caveat = `${doc.bitsPerChannel}-bit documents are not rendered`;
    return unavailable(missing, caveat);
  }
  const preview = previewImage(doc);
  if (!preview) return unavailable(missing);
  // Some files store a blank white composite instead of the real one.
  if (isUniform(preview.data)) {
    const caveat = "the stored preview is blank";
    return unavailable(missing, caveat);
  }

  let squares = 0;
  let maxError = 0;
  let pixels = 0;
  const ours = new QuarterGrid(doc.width, doc.height);
  const theirs = new QuarterGrid(doc.width, doc.height);
  composeBands(
    doc,
    (band) => {
      for (let i = 0; i < band.width * band.rows; i++) {
        const p = (band.y0 * band.width + i) * 4;
        const a = band.data[i * 4 + 3]!;
        const refAlpha = preview.data[p + 3]! / 255;
        if (a <= 0 && refAlpha <= 0) continue;
        pixels++;
        const x = i % band.width;
        const y = band.y0 + Math.floor(i / band.width);
        const q = i * 4;
        ours.add(
          x,
          y,
          band.data[q]! * 255,
          band.data[q + 1]! * 255,
          band.data[q + 2]! * 255,
          a * 255,
        );
        theirs.add(
          x,
          y,
          preview.data[p]! * refAlpha,
          preview.data[p + 1]! * refAlpha,
          preview.data[p + 2]! * refAlpha,
          preview.data[p + 3]!,
        );
        for (let c = 0; c < 3; c++) {
          const value = Math.round(band.data[i * 4 + c]! * 255);
          const error = Math.abs(value - preview.data[p + c]! * refAlpha);
          squares += error * error;
          if (error > maxError) maxError = error;
        }
      }
    },
    options,
  );
  const psnr = score(squares, pixels);
  const psnrQuarter = ours.psnr(theirs);
  const cover = coveringLayer(doc);
  const caveat =
    doc.layers.length === 0
      ? "the file has no layers, the preview is the image itself"
      : cover && `the opaque top layer "${cover}" hides every other layer`;
  return {
    available: true,
    ...(caveat && { caveat }),
    psnr,
    psnrQuarter,
    maxError,
    pixels,
    missing,
  };
}

function unavailable(missing: DocumentVerification["missing"], caveat?: string) {
  return {
    available: false as const,
    ...(caveat && { caveat }),
    psnr: null,
    psnrQuarter: null,
    maxError: 0,
    pixels: 0,
    missing,
  };
}

const CELL = 4;

/**
 * Premultiplied RGBA of a document summed over 4x4 cells of the document grid. Photoshop's
 * resampler has its own sub-pixel phase, which the raw PSNR counts as error (a quarter pixel is
 * worth 11 dB). Averaging both sides over cells measures where the content lands instead.
 */
export class QuarterGrid {
  private readonly columns: number;
  private readonly sums: Float64Array;

  constructor(width: number, height: number) {
    this.columns = Math.ceil(width / CELL);
    this.sums = new Float64Array(this.columns * Math.ceil(height / CELL) * 4);
  }

  /** Adds one pixel: premultiplied r, g, b and alpha, all on the 0..255 scale. */
  add(x: number, y: number, r: number, g: number, b: number, a: number): void {
    const o = (Math.floor(y / CELL) * this.columns + Math.floor(x / CELL)) * 4;
    this.sums[o] = this.sums[o]! + r;
    this.sums[o + 1] = this.sums[o + 1]! + g;
    this.sums[o + 2] = this.sums[o + 2]! + b;
    this.sums[o + 3] = this.sums[o + 3]! + a;
  }

  /** PSNR in dB against another grid over the cells where either has coverage; `null` if equal. */
  psnr(other: QuarterGrid): number | null {
    const area = CELL * CELL;
    let squares = 0;
    let cells = 0;
    for (let o = 0; o < this.sums.length; o += 4) {
      if (this.sums[o + 3]! <= 0 && other.sums[o + 3]! <= 0) continue;
      cells++;
      for (let c = 0; c < 3; c++) {
        const error = (this.sums[o + c]! - other.sums[o + c]!) / area;
        squares += error * error;
      }
    }
    // Float sums of identical images differ by rounding noise: far above any real error.
    const psnr = score(squares, cells);
    return psnr !== null && psnr > 120 ? null : psnr;
  }
}

/** PSNR in dB of a sum of squared errors over `pixels` RGB pixels; `null` when it is zero. */
function score(squares: number, pixels: number): number | null {
  const mse = pixels > 0 ? squares / (pixels * 3) : 0;
  return mse === 0 ? null : 10 * Math.log10((255 * 255) / mse);
}

function isUniform(data: ArrayLike<number>): boolean {
  for (let i = 4; i < data.length; i++) if (data[i] !== data[i - 4]) return false;
  return true;
}

/** Name of the topmost visible layer when it is a plain opaque layer covering the document. */
function coveringLayer(doc: PsdDocument): string | undefined {
  const top = doc.layers.find((layer) => layer.visible);
  const { bounds } = top ?? {};
  const plain =
    top &&
    !top.children &&
    !top.clipping &&
    top.blendMode === "normal" &&
    top.opacity === 1 &&
    top.fillOpacity === 1 &&
    !(top.mask && !top.mask.disabled);
  const image = top && layerImage(top);
  if (!plain || !bounds || !image) return undefined;
  if (bounds.left > 0 || bounds.top > 0 || bounds.right < doc.width || bounds.bottom < doc.height) {
    return undefined;
  }
  for (let i = 3; i < image.data.length; i += 4) if (image.data[i] !== 255) return undefined;
  return top.name;
}

/** Warnings name the layer after the feature: `unsupported: curves adjustment on "Name"`. */
function missingFeatures(warnings: Warning[]): { feature: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const { message } of warnings) {
    // Text layers are drawn from their stored pixels: nothing is missing.
    if (message.endsWith("(stored pixels used)")) continue;
    const feature = message.replace(/ on ".*"$/, "").replace(/ layer ".*?"/, " layer");
    counts.set(feature, (counts.get(feature) ?? 0) + 1);
  }
  return [...counts].map(([feature, count]) => ({ feature, count }));
}

export type Placement = "mesh" | "perspective" | "plain";

export interface LayerVerification {
  id: number;
  name: string;
  selector: string;
  /** The placement: a custom warp mesh, a non-rectangular quad, or a plain rectangle. */
  kind: Placement;
  /** False when the layer cannot be recomputed: `reason` says why. */
  available: boolean;
  reason?: string;
  /** PSNR in dB over premultiplied RGB. `null` when the render is identical. */
  psnr: number | null;
  /** Same measure after a 4x4 box average of both sides: insensitive to sub-pixel phase. */
  psnrQuarter: number | null;
  /** Largest per-channel error on the 0..255 scale. */
  maxError: number;
  /** Pixels compared: those where the render or the stored layer is not fully transparent. */
  pixels: number;
}

/**
 * Layer oracle: the pixels Photoshop stored for a smart object are its own render of the
 * content. Recompute the layer from the content and compare, on premultiplied RGB, over the
 * part of the document canvas where either side has pixels.
 */
export function verifyLayers(doc: PsdDocument): LayerVerification[] {
  return smartObjects(doc).map((layer) => verifyLayer(doc, layer));
}

function verifyLayer(doc: PsdDocument, layer: Layer): LayerVerification {
  const base = {
    id: layer.id,
    name: layer.name,
    selector: layer.selector ?? `id:${layer.id}`,
    kind: placementOf(layer),
    psnr: null,
    psnrQuarter: null,
    maxError: 0,
    pixels: 0,
  };
  const skip = (reason: string) => ({ ...base, available: false, reason });
  const stored = layerImage(layer);
  if (doc.bitsPerChannel !== 8) return skip(`${doc.bitsPerChannel}-bit documents are not rendered`);
  if (!stored || !layer.bounds) return skip("no stored pixels");
  const why = unrenderable(layer);
  if (why) return skip(why);
  const render = renderSmartObject(doc, layer, renderDocument);
  if ("reason" in render) return skip(render.reason);

  const { bounds, image } = render.pixels;
  const sb = layer.bounds;
  const left = Math.max(0, Math.min(sb.left, bounds.left));
  const top = Math.max(0, Math.min(sb.top, bounds.top));
  const right = Math.min(doc.width, Math.max(sb.right, bounds.right));
  const bottom = Math.min(doc.height, Math.max(sb.bottom, bounds.bottom));
  let squares = 0;
  let maxError = 0;
  let pixels = 0;
  const ours = new QuarterGrid(doc.width, doc.height);
  const theirs = new QuarterGrid(doc.width, doc.height);
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const po = pixelAt(image, x - bounds.left, y - bounds.top);
      const ps = pixelAt(stored, x - sb.left, y - sb.top);
      const ao = po < 0 ? 0 : image.data[po + 3]! / 255;
      const as = ps < 0 ? 0 : stored.data[ps + 3]! / 255;
      if (ao <= 0 && as <= 0) continue;
      pixels++;
      // Premultiplied, on the 0..255 scale.
      const [r1, g1, b1] = premultiplied(image.data, po, ao);
      const [r2, g2, b2] = premultiplied(stored.data, ps, as);
      for (const error of [Math.abs(r1 - r2), Math.abs(g1 - g2), Math.abs(b1 - b2)]) {
        squares += error * error;
        if (error > maxError) maxError = error;
      }
      ours.add(x, y, r1, g1, b1, ao * 255);
      theirs.add(x, y, r2, g2, b2, as * 255);
    }
  }
  const psnrQuarter = ours.psnr(theirs);
  return {
    ...base,
    available: true,
    psnr: score(squares, pixels),
    psnrQuarter,
    maxError,
    pixels,
  };
}

/** Premultiplied RGB of the pixel at offset `o` (-1: outside the image), 0..255. */
function premultiplied(
  data: ArrayLike<number>,
  o: number,
  alpha: number,
): [number, number, number] {
  return o < 0 ? [0, 0, 0] : [data[o]! * alpha, data[o + 1]! * alpha, data[o + 2]! * alpha];
}

/** Offset of a pixel in the RGBA data, or -1 outside the image. */
function pixelAt(image: { width: number; height: number }, x: number, y: number): number {
  return x < 0 || y < 0 || x >= image.width || y >= image.height ? -1 : (y * image.width + x) * 4;
}

function placementOf(layer: Layer): Placement {
  const smart = layer.smartObject!;
  if (smart.warp.style === "custom") return "mesh";
  const [a, b, c, d] = smart.quad;
  const tolerance = 0.5;
  const rectangle =
    Math.abs(a[1] - b[1]) < tolerance &&
    Math.abs(c[1] - d[1]) < tolerance &&
    Math.abs(a[0] - d[0]) < tolerance &&
    Math.abs(b[0] - c[0]) < tolerance;
  return rectangle ? "plain" : "perspective";
}
