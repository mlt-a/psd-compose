import { stat } from "node:fs/promises";
import {
  composedAverage,
  coverageRows,
  movedPixels,
  renderDocument,
  renderLayer,
} from "./composite/compose.ts";
import { loadLogo, loadPlaced, loadSource, rasterizeSource, writeImage } from "./image-io.ts";
import type { Fit, LoadedSource } from "./image-io.ts";
import type { Placement } from "./placement.ts";
import { createWarning, isHexColor, missingHashHint } from "./psd/model.ts";
import type { Layer, PsdDocument, Quad, Warning } from "./psd/model.ts";
import { coverCandidate, isOpaque } from "./psd/cover.ts";
import {
  addedDisplace,
  forgetLayerImage,
  linkAddedDisplace,
  linkDecodedImage,
} from "./psd/pixels.ts";
import type { Displacement } from "./psd/pixels.ts";
import { solveColor } from "./match-color.ts";
import type { Rgb } from "./match-color.ts";
import { readPsdFile } from "./psd/read.ts";
import {
  resolveFill,
  resolveLayer,
  resolveReplaceTarget,
  resolveSelector,
  smartObjects,
} from "./psd/selector.ts";
import { buildReport } from "./report.ts";
import type { DocumentReport, MatchedColor, Replacement } from "./report.ts";
import type { Raster } from "./raster/buffer.ts";
import { luminanceMap, meanLuminance } from "./raster/luminance.ts";
import { MIN_THREAD_PX, embroider } from "./raster/embroidery.ts";
import { contentRaster, invalidateContent } from "./smart-object/content.ts";
import { meanSide, sides } from "./smart-object/homography.ts";
import { invalidateRender, unrenderable } from "./smart-object/render.ts";

/** Texels per document pixel of an SVG placed larger than its content. */
const SVG_OVERSAMPLE = 2;
/** Largest side of a drawn SVG: its pyramid holds float RGBA. */
const MAX_SVG_SIDE = 4096;

/**
 * How many times the content size an SVG is drawn, for its largest placement. Only an enlarged
 * content gains: a reduced one is read from the mip pyramid, which a finer drawing does not
 * sharpen. A whole number keeps the aspect of the content exactly.
 */
function svgScale(placed: Layer[], contentWidth: number, contentHeight: number): number {
  const width = Math.round(contentWidth);
  const height = Math.round(contentHeight);
  let ratio = 0;
  for (const l of placed) {
    const [top, right, bottom, left] = sides(l.smartObject!.quad);
    const across = Math.max(top, bottom) / width;
    const down = Math.max(left, right) / height;
    ratio = Math.max(ratio, across, down);
  }
  if (ratio <= 1) return 1;
  const cap = Math.floor(MAX_SVG_SIDE / Math.max(width, height));
  return Math.max(1, Math.min(Math.ceil(SVG_OVERSAMPLE * ratio), cap));
}

const THREAD_WARNING = "embroidery thread";

/** A thread of `thread` document pixels, in pixels of the content shown through `quad`: 0 for a quad with no size. */
function threadInContentPixels(content: Raster, quad: Quad, thread: number): number {
  const side = meanSide(quad);
  return side > 0 ? ((content.width + content.height) / 2) * (thread / side) : 0;
}

export interface ReplaceOptions {
  fit?: Fit;
  placement?: Placement;
}

export interface DisplaceOptions {
  /** Displacement in percent of 128 px, as in the displace filter (default 10). */
  scale?: number;
  /** Deviation, in pixels, of the blur applied to the map (default 2). */
  blur?: number;
}

export interface EmbroiderOptions {
  /** Width of a thread in document pixels (default 2). */
  thread?: number;
  /** Direction of the threads in degrees, clockwise from the x axis (default 45). */
  angle?: number;
}

export interface OpenOptions {
  /** File read by displace filters, when the PSD does not carry it. */
  displacementMap?: string;
  /** Draw smart objects from the pixels Photoshop stored, not from their content. */
  storedPixels?: boolean;
}

/** A PSD open for editing: operations change it in memory, and nothing writes back to the file. */
export class Document {
  readonly psd: PsdDocument;
  readonly #storedPixels: boolean;
  readonly #replacements: Replacement[] = [];
  /** The embroidery of each source, as a selector of its first layer: a replacement drops it. */
  readonly #stitching = new Map<string, { selector: string; options: EmbroiderOptions }>();
  #raster: Raster | undefined;

  private constructor(psd: PsdDocument, storedPixels: boolean) {
    this.psd = psd;
    this.#storedPixels = storedPixels;
  }

  static async open(path: string, options: OpenOptions = {}): Promise<Document> {
    const psd = await readPsdFile(path, { displacementMap: options.displacementMap });
    return new Document(psd, !!options.storedPixels);
  }

  /**
   * Replaces what a selector designates (see `resolveReplaceTarget`): the content of smart
   * objects, or the color of a fill layer. With a `placement`, the source (an image, not a
   * color) is drawn in a wrapper SVG at the content size of each target, and `fit` has no effect.
   */
  async replace(
    selector: string,
    source: string | Uint8Array,
    options: ReplaceOptions = {},
  ): Promise<Replacement> {
    const targets = resolveReplaceTarget(this.psd, selector);
    if (targets[0]!.kind !== "fill")
      return this.#replaceContent(selector, targets, source, options);
    if (options.placement) {
      throw new Error(
        `Cannot place a logo on fill layer "${targets[0]!.name}": it takes a #rrggbb color`,
      );
    }
    return this.#recolor(selector, targets[0]!, source);
  }

  /**
   * Replaces the content of the smart objects a selector designates (see `resolveSelector`: a
   * bare name shared by several smart objects designates the visible ones). The source is drawn
   * at the size of the content, so that the placement (perspective, mesh) applies to it as to the
   * original; an SVG at a whole multiple of it, see `svgScale`. Layers that share a source change
   * together: the result lists them all.
   */
  async replaceSmartObject(
    selector: string,
    source: string | Uint8Array,
    options: ReplaceOptions = {},
  ): Promise<Replacement> {
    return this.#replaceContent(selector, resolveSelector(this.psd, selector), source, options);
  }

  async #replaceContent(
    selector: string,
    targets: Layer[],
    source: string | Uint8Array,
    { fit = "contain", placement }: ReplaceOptions,
  ): Promise<Replacement> {
    // Layers that share a source have the same content.
    const contents = new Map(targets.map((l) => [l.smartObject!.sourceId, l.smartObject!]));
    const affected = smartObjects(this.psd).filter((l) => contents.has(l.smartObject!.sourceId));
    this.#assertRenderable(affected, "replace the content of");
    for (const l of affected) {
      const { contentWidth, contentHeight } = l.smartObject!;
      if (Math.round(contentWidth) < 1 || Math.round(contentHeight) < 1) {
        throw new Error(`Cannot replace the content of "${l.selector}": its size is unknown`);
      }
    }
    // A placement is a wrapper SVG per content size: read the logo once.
    const logo = placement && (await loadLogo(source));
    const loaded = logo ? undefined : await loadSource(source);
    const sources: LoadedSource[] = loaded ? [loaded] : [];
    // Draw every size before linking any: a failure must not leave the document half replaced.
    const bySize = new Map<string, Promise<Raster>>();
    const drawn = await Promise.all(
      [...contents].map(async ([sourceId, { contentWidth, contentHeight }]) => {
        const placed = affected.filter((l) => l.smartObject!.sourceId === sourceId);
        const content = logo
          ? loadPlaced(logo, placement!, Math.round(contentWidth), Math.round(contentHeight))
          : loaded!;
        if (logo) sources.push(content);
        const scale = content.svg ? svgScale(placed, contentWidth, contentHeight) : 1;
        const width = Math.round(contentWidth) * scale;
        const height = Math.round(contentHeight) * scale;
        const size = `${width}x${height}`;
        if (!bySize.has(size)) bySize.set(size, rasterizeSource(content, width, height, fit));
        return [sourceId, await bySize.get(size)!] as const;
      }),
    );
    this.#applyContent(affected, new Map(drawn));
    for (const sourceId of contents.keys()) this.#stitching.delete(sourceId);
    // What was said about the old content no longer applies.
    const ids = new Set(affected.map((l) => l.id));
    this.psd.warnings = this.psd.warnings.filter(
      (w) =>
        !(
          w.layerId !== undefined &&
          ids.has(w.layerId) &&
          (w.code === "smart-object" || w.code === "embedded" || w.code === "source")
        ),
    );
    // Several content sizes read the same logo: one warning each.
    const warnings = new Map(sources.flatMap((s) => s.warnings).map((w) => [JSON.stringify(w), w]));
    for (const { level, feature, detail } of warnings.values()) {
      this.psd.warnings.push(createWarning("source", level, feature, targets[0]!, detail));
    }
    const replacement = {
      selector,
      affectedLayers: affected.map((l) => ({ id: l.id, selector: l.selector ?? `id:${l.id}` })),
    };
    this.#replacements.push(replacement);
    return replacement;
  }

  /**
   * Refuses smart objects drawn from their stored pixels, by the document or because they cannot
   * be recomputed: `action` would not show on them. Refuse, do not skip them.
   */
  #assertRenderable(layers: Layer[], action: string): void {
    if (this.#storedPixels) {
      throw new Error(`Cannot ${action} a smart object when drawing stored pixels`);
    }
    for (const l of layers) {
      const why = unrenderable(l);
      if (why) throw new Error(`Cannot ${action} "${l.selector}": ${why}`);
    }
  }

  /**
   * Turns the content of the smart objects a selector designates (see `resolveSelector`) into an
   * embroidered logo (see `embroider`). The thread is measured in document pixels: it is scaled
   * to the content by the placement of the first smart object of each source, so layers that
   * share a source share the stitching. The content is the one in the file, or the last
   * replacement; the placement (perspective, mesh) and the displacements apply to the result.
   */
  embroider(selector: string, { thread = 2, angle = 45 }: EmbroiderOptions = {}): void {
    if (!Number.isFinite(thread) || thread <= 0 || !Number.isFinite(angle)) {
      throw new Error("Cannot embroider: thread must be a number above 0 and angle a number");
    }
    const first = new Map<string, Layer>();
    for (const l of resolveSelector(this.psd, selector)) {
      if (!first.has(l.smartObject!.sourceId)) first.set(l.smartObject!.sourceId, l);
    }
    const affected = smartObjects(this.psd).filter((l) => first.has(l.smartObject!.sourceId));
    this.#assertRenderable(affected, "embroider");
    // Embroider every source before linking any: a failure must not leave the document half done.
    const stitched = new Map<string, Raster>();
    const thin: Warning[] = [];
    for (const [sourceId, layer] of first) {
      const content = contentRaster(this.psd, layer.smartObject!, renderDocument);
      const pixels = threadInContentPixels(content, layer.smartObject!.quad, thread);
      if (!(pixels > 0))
        throw new Error(`Cannot embroider "${selector}": its placement has no size`);
      if (pixels < MIN_THREAD_PX) {
        // Under two texels a thread has no profile left: the stitches turn to moiré or a flat tint.
        const detail = `${pixels.toFixed(2)} content px per thread: replace with a larger image or raise thread=`;
        thin.push(createWarning("source", "approximate", THREAD_WARNING, layer, detail));
      }
      stitched.set(sourceId, embroider(content, { thread: pixels, angle }));
    }
    this.#applyContent(affected, stitched);
    for (const [sourceId, layer] of first) {
      this.#stitching.set(sourceId, { selector: `id:${layer.id}`, options: { thread, angle } });
    }
    // A second embroidery replaces the warning of the first.
    const ids = new Set(affected.map((l) => l.id));
    this.psd.warnings = this.psd.warnings.filter(
      (w) => !(w.feature === THREAD_WARNING && w.layerId !== undefined && ids.has(w.layerId)),
    );
    this.psd.warnings.push(...thin);
  }

  /** Links a new content to each source, and drops what was drawn from the old one. */
  #applyContent(affected: Layer[], rasters: Map<string, Raster>): void {
    for (const [sourceId, raster] of rasters) {
      linkDecodedImage(this.psd, sourceId, raster);
      invalidateContent(this.psd, sourceId);
    }
    for (const l of affected) invalidateRender(l);
    this.#raster = undefined;
  }

  /**
   * Displaces the smart objects a selector designates (see `resolveSelector`) by the luminance of
   * another layer, drawn alone with its masks and whether it is visible or not. That luminance,
   * relative to its mean under the smart objects, makes a displacement map (see `luminanceMap`)
   * that is applied after the filters of the file. A flat source moves nothing. A second call
   * replaces the first; a replacement of the content keeps it.
   */
  displace(selector: string, source: string, { scale = 10, blur = 2 }: DisplaceOptions = {}): void {
    if (!Number.isFinite(scale) || !Number.isFinite(blur) || blur < 0) {
      throw new Error("Cannot displace: scale must be a number and blur a number of 0 or more");
    }
    const targets = resolveSelector(this.psd, selector);
    this.#assertRenderable(targets, "displace");
    const sourceLayer = resolveLayer(this.psd, source);
    // The mean is measured under the smart objects as the file draws them, not under an earlier
    // call's displacement. A call that fails leaves that displacement in place.
    const previous = targets.map(addedDisplace);
    const set = (displaces: (Displacement | undefined)[]) => {
      for (const [i, l] of targets.entries()) {
        linkAddedDisplace(l, displaces[i]);
        invalidateRender(l);
      }
    };
    set([]);
    const light = renderLayer(this.psd, sourceLayer);
    // Where the smart objects show before the displacement, which the map is measured under. One
    // render at a time: each is the size of the canvas.
    const psd = this.psd;
    const coverages = (function* () {
      for (const l of targets) yield renderLayer(psd, l);
    })();
    const mean = meanLuminance(light, coverages);
    if (mean === undefined) {
      set(previous);
      throw new Error(
        `Cannot displace "${selector}" by "${source}": the layer does not cover the smart object`,
      );
    }
    const map = luminanceMap(light, { blur, mean });
    set(targets.map(() => ({ map, horizontalScale: scale, verticalScale: scale })));
    this.#raster = undefined;
  }

  /**
   * Changes the color of a solid color fill layer. Its stored pixels are dropped: the layer is
   * drawn from the new color, with its mask, opacity, clipping and blend mode.
   */
  setFillColor(selector: string, color: string): Replacement {
    return this.#recolor(selector, resolveFill(this.psd, selector), color);
  }

  #recolor(selector: string, layer: Layer, color: string | Uint8Array): Replacement {
    if (this.#storedPixels) {
      throw new Error("Cannot recolor a fill layer when drawing stored pixels");
    }
    if (layer.fill?.type !== "color") {
      throw new Error(
        `Cannot recolor "${layer.name}": it is a ${layer.fill?.type ?? "unknown"} fill, only solid colors can change`,
      );
    }
    const hex = typeof color === "string" ? color.trim().toLowerCase() : "";
    if (!isHexColor(hex)) {
      const hint = typeof color === "string" ? missingHashHint(color) : undefined;
      const text = typeof color === "string" ? color : "";
      const given =
        typeof color !== "string"
          ? "a file"
          : `"${text.length > 30 ? `${text.slice(0, 30)}...` : text}"`;
      throw new Error(
        `Cannot recolor fill layer "${layer.name}": ${hint ?? `a fill layer takes a #rrggbb color, not ${given}`}`,
      );
    }
    layer.fill = { type: "color", color: hex };
    forgetLayerImage(layer);
    this.#raster = undefined;
    const replacement = {
      selector,
      affectedLayers: [{ id: layer.id, selector: `id:${layer.id}` }],
    };
    this.#replacements.push(replacement);
    return replacement;
  }

  /**
   * Replaces what a selector designates with the solid color `target`, adjusted until the
   * composed average color of the visible layers it designates (see `composedAverage`, their
   * coverages added together) is the target: a blend mode or the base under a clipped layer
   * shifts what shows. Only the pixels the color reaches count: those that change between the
   * first source and a probe source (what an opaque layer above hides does not). Each try renders
   * only the rows where those layers show. When no source
   * color reaches the target, the closest is kept, with a `notice` warning that names both.
   * Replaces any earlier replacement of the selector and returns the source color and the
   * composed color reached, `#rrggbb`. `undefined` when the layers show nowhere: the target is
   * then the source, with a warning.
   */
  async matchColor(selector: string, target: string): Promise<MatchedColor | undefined> {
    const wanted = target.trim().toLowerCase();
    if (!isHexColor(wanted)) {
      throw new Error(
        `Cannot match "${target}": ${missingHashHint(target) ?? "a color is written #rrggbb"}`,
      );
    }
    const layers = resolveReplaceTarget(this.psd, selector);
    // A replacement starts the content again: stitch it anew, or the color would be measured bare.
    const stitching = new Map<string, { selector: string; options: EmbroiderOptions }>();
    for (const l of layers) {
      const entry = l.smartObject && this.#stitching.get(l.smartObject.sourceId);
      if (entry) stitching.set(l.smartObject!.sourceId, entry);
    }
    const known = this.#replacements.length;
    const options = { storedPixels: this.#storedPixels };
    let rows: [number, number] | undefined;
    let current = "";
    const use = async (source: Rgb) => {
      current = toHex(source);
      await this.replace(selector, current);
      for (const stitch of stitching.values()) this.embroider(stitch.selector, stitch.options);
    };
    // The pixels the layers' color reaches, found once from the first source and a probe far
    // from it: what an opaque layer above hides never moves and is not measured.
    let moved: Uint8Array | undefined;
    const solved = await solveColor(fromHex(wanted), async (source) => {
      await use(source);
      rows ??= coverageRows(this.psd, layers, options);
      if (!rows) return undefined;
      const render = () => renderDocument(this.psd, { ...options, rows });
      const raster = render();
      if (!moved) {
        await use(source.map((v) => (v < 128 ? 255 : 0)) as Rgb);
        moved = movedPixels(raster, render());
        await use(source);
      }
      return composedAverage(this.psd, raster, layers, { ...options, rows, moved });
    });
    const code = "match-color";
    this.psd.warnings = this.psd.warnings.filter(
      (w) => !(w.code === code && layers.some((l) => l.id === w.layerId)),
    );
    if (!solved) {
      this.#replacements.splice(known);
      this.psd.warnings.push(
        createWarning(
          code,
          "notice",
          "color not matched",
          layers[0]!,
          "the layer shows nowhere or its color changes nothing",
        ),
      );
      return undefined;
    }
    const source = toHex(solved.source);
    if (source !== current) await use(solved.source);
    const composed = toHex(solved.composed);
    if (solved.composed.some((v, c) => Math.abs(v - fromHex(wanted)[c]!) > 1)) {
      this.psd.warnings.push(
        createWarning(
          code,
          "notice",
          "color not matched",
          layers[0]!,
          `target ${wanted}, composed ${composed} from source ${source}`,
        ),
      );
    }
    // The tries are one replacement: the one the caller made, else the last of the tries.
    const tries = this.#replacements.splice(known);
    const replacement =
      this.#replacements.findLast((r) => r.selector === selector) ?? tries.at(-1)!;
    if (!this.#replacements.includes(replacement)) this.#replacements.push(replacement);
    replacement.matched = { source, composed };
    return replacement.matched;
  }

  /** Shows or hides any layer, group or not. A hidden group hides its children. */
  setVisible(selector: string, visible: boolean): void {
    resolveLayer(this.psd, selector).visible = visible;
    this.#raster = undefined;
  }

  /**
   * Hides the covering layers (see `coverWarning`) and returns their ids, top to bottom. The
   * warning names one layer at a time, so this repeats until none is left: hiding an instruction
   * layer can uncover another one. Each pass hides one top-level layer, so the number of
   * top-level layers bounds the loop. A smart object or a fill layer is never hidden: it is what
   * a replacement targets, and the cover warning keeps naming it.
   */
  hideCovers(): number[] {
    const hidden: number[] = [];
    for (let pass = 0; pass < this.psd.layers.length; pass++) {
      const layer = coverCandidate(this.psd);
      if (!layer || layer.smartObject || layer.fill || !isOpaque(layer)) break;
      layer.visible = false;
      hidden.push(layer.id);
    }
    this.#raster = undefined;
    return hidden;
  }

  /** The composite of the document in its current state. */
  render(): Raster {
    this.#raster ??= renderDocument(this.psd, { storedPixels: this.#storedPixels });
    return this.#raster;
  }

  /**
   * Writes the render as a PNG or a JPEG (`format`, else from the extension of `path`), resized
   * to `width` if given with the ratio kept.
   */
  async export(
    path: string,
    { format = /\.jpe?g$/i.test(path) ? "jpeg" : "png", width, quality }: ExportOptions = {},
  ): Promise<ExportedFile> {
    // sharp writes an image to any extension: a PSD path would be overwritten with a PNG.
    if (/\.ps[bd]$/i.test(path)) throw new Error(`refusing to write an image over a PSD: ${path}`);
    await writeImage(path, this.render(), { format, width, quality });
    const outWidth = width ?? this.psd.width;
    const height = Math.round((this.psd.height * outWidth) / this.psd.width);
    return { path, format, width: outWidth, height, outputBytes: (await stat(path)).size };
  }

  report(): DocumentReport {
    return buildReport(this.psd, this.render(), this.#replacements, {
      storedPixels: this.#storedPixels,
    });
  }
}

function toHex(rgb: readonly number[]): string {
  return `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
}

function fromHex(hex: string): Rgb {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
}

export interface ExportOptions {
  format?: "png" | "jpeg";
  width?: number;
  /** JPEG quality, 1 to 100 (default 92). */
  quality?: number;
}

export interface ExportedFile {
  path: string;
  format: "png" | "jpeg";
  width: number;
  height: number;
  outputBytes: number;
}

/**
 * The report of a PSD without a render, for describing a file. Pixels are read only when the top layer
 * could cover the document: that is the one case that needs them.
 */
export async function inspectFile(
  path: string,
): Promise<{ psd: PsdDocument; report: DocumentReport }> {
  let psd = await readPsdFile(path, { pixels: false });
  if (coverCandidate(psd)) psd = await readPsdFile(path);
  return { psd, report: buildReport(psd, undefined, []) };
}
