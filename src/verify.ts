import { composeBands, renderDocument } from "./composite/compose.ts";
import type { ComposeOptions } from "./composite/compose.ts";
import { applyMask, buildMask } from "./composite/mask.ts";
import { buildVectorMask } from "./composite/vector-mask.ts";
import type { MaskPlane } from "./composite/mask.ts";
import { layerImage, previewImage } from "./psd/pixels.ts";
import type { Bounds, Layer, PsdDocument, Warning } from "./psd/model.ts";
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

/** The topmost visible layer when it is a plain layer spanning the document (pixels not read). */
export function coverCandidate(doc: PsdDocument): Layer | undefined {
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
  if (!plain || !bounds) return undefined;
  if (bounds.left > 0 || bounds.top > 0 || bounds.right < doc.width || bounds.bottom < doc.height) {
    return undefined;
  }
  return top;
}

/** Name of the topmost visible layer when it is a plain opaque layer covering the document. */
export function coveringLayer(doc: PsdDocument): string | undefined {
  const top = coverCandidate(doc);
  const image = top && layerImage(top);
  if (!top || !image) return undefined;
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
  /** Types of the smart filters applied to the layer. */
  filters: string[];
  /** False when the layer cannot be recomputed: `reason` says why. */
  available: boolean;
  reason?: string;
  /** PSNR in dB over premultiplied RGB. `null` when the render is identical. */
  psnr: number | null;
  /** Same measure after a 4x4 box average of both sides: insensitive to sub-pixel phase. */
  psnrQuarter: number | null;
  /** The 1/4 measure with both sides multiplied by the masks of the layer and its groups. */
  psnrQuarterVisible: number | null;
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
    filters: layer.smartObject!.filters.filter((f) => f.enabled).map((f) => f.type),
    psnr: null,
    psnrQuarter: null,
    psnrQuarterVisible: null,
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
  const region = {
    left: Math.max(0, Math.min(sb.left, bounds.left)),
    top: Math.max(0, Math.min(sb.top, bounds.top)),
    right: Math.min(doc.width, Math.max(sb.right, bounds.right)),
    bottom: Math.min(doc.height, Math.max(sb.bottom, bounds.bottom)),
  };
  const planes = [layer, ...(ancestorsOf(doc.layers, layer) ?? [])]
    .flatMap((l) => [buildMask(l), buildVectorMask(l, doc.width, doc.height)])
    .filter((plane) => plane !== undefined);
  return {
    ...base,
    available: true,
    ...comparePixels(
      { image, left: bounds.left, top: bounds.top },
      { image: stored, left: sb.left, top: sb.top },
      region,
      planes,
      doc,
    ),
  };
}

/** A straight RGBA image placed at (`left`, `top`) in document space. */
interface Placed {
  image: { width: number; height: number; data: ArrayLike<number> };
  left: number;
  top: number;
}

/**
 * Compares two placed images over `region`, on premultiplied RGB. The visible measure first
 * multiplies both sides by `planes` (the masks of the layer and of its ancestor groups): what
 * a mask hides is out of the document, whatever the layer holds there.
 */
export function comparePixels(
  ours: Placed,
  theirs: Placed,
  region: Bounds,
  planes: MaskPlane[],
  doc: { width: number; height: number },
): Pick<LayerVerification, "psnr" | "psnrQuarter" | "psnrQuarterVisible" | "maxError" | "pixels"> {
  let squares = 0;
  let maxError = 0;
  let pixels = 0;
  const oursRaw = new QuarterGrid(doc.width, doc.height);
  const theirsRaw = new QuarterGrid(doc.width, doc.height);
  const oursSeen = new QuarterGrid(doc.width, doc.height);
  const theirsSeen = new QuarterGrid(doc.width, doc.height);
  const visible = new Float32Array(doc.width * 4);
  for (let y = region.top; y < region.bottom; y++) {
    visible.fill(1);
    for (const plane of planes) applyMask(plane, y, visible, region.left, region.right);
    for (let x = region.left; x < region.right; x++) {
      const po = pixelAt(ours.image, x - ours.left, y - ours.top);
      const ps = pixelAt(theirs.image, x - theirs.left, y - theirs.top);
      const ao = po < 0 ? 0 : ours.image.data[po + 3]! / 255;
      const as = ps < 0 ? 0 : theirs.image.data[ps + 3]! / 255;
      if (ao <= 0 && as <= 0) continue;
      pixels++;
      // Premultiplied, on the 0..255 scale.
      const [r1, g1, b1] = premultiplied(ours.image.data, po, ao);
      const [r2, g2, b2] = premultiplied(theirs.image.data, ps, as);
      for (const error of [Math.abs(r1 - r2), Math.abs(g1 - g2), Math.abs(b1 - b2)]) {
        squares += error * error;
        if (error > maxError) maxError = error;
      }
      oursRaw.add(x, y, r1, g1, b1, ao * 255);
      theirsRaw.add(x, y, r2, g2, b2, as * 255);
      const f = visible[x * 4 + 3]!;
      oursSeen.add(x, y, r1 * f, g1 * f, b1 * f, ao * 255 * f);
      theirsSeen.add(x, y, r2 * f, g2 * f, b2 * f, as * 255 * f);
    }
  }
  return {
    psnr: score(squares, pixels),
    psnrQuarter: oursRaw.psnr(theirsRaw),
    psnrQuarterVisible: oursSeen.psnr(theirsSeen),
    maxError,
    pixels,
  };
}

/** The groups that contain `target`, innermost first; `undefined` when it is not in `layers`. */
function ancestorsOf(layers: Layer[], target: Layer): Layer[] | undefined {
  for (const layer of layers) {
    if (layer === target) return [];
    const inside = layer.children && ancestorsOf(layer.children, target);
    if (inside) return [...inside, layer];
  }
  return undefined;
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
