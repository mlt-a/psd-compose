import { renderDocument } from "./composite/compose.ts";
import { rasterizeSource, writeImage } from "./image-io.ts";
import type { Fit } from "./image-io.ts";
import { createWarning } from "./psd/model.ts";
import type { PsdDocument } from "./psd/model.ts";
import { coverCandidate } from "./psd/cover.ts";
import { linkDecodedImage } from "./psd/pixels.ts";
import { readPsdFile } from "./psd/read.ts";
import { resolveFill, resolveLayer, resolveSelector, smartObjects } from "./psd/selector.ts";
import { buildReport } from "./report.ts";
import type { DocumentReport, Replacement } from "./report.ts";
import type { Raster } from "./raster/buffer.ts";
import { invalidateContent } from "./smart-object/content.ts";
import { invalidateRender, unrenderable } from "./smart-object/render.ts";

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
   * Replaces the content of a smart object. The source is drawn at the size of the content, so
   * that the placement (perspective, mesh) applies to it as to the original. Layers that share
   * the source change together: the result lists them.
   */
  async replaceSmartObject(
    selector: string,
    source: string | Uint8Array,
    { fit = "contain" }: { fit?: Fit } = {},
  ): Promise<Replacement> {
    // The stored pixels are the old content: a replacement would change nothing on screen.
    if (this.#storedPixels) {
      throw new Error("Cannot replace the content of a smart object when drawing stored pixels");
    }
    const layer = resolveSelector(this.psd, selector);
    const smart = layer.smartObject!;
    const linked = new Set(smart.sharedWith);
    const affected = smartObjects(this.psd).filter((l) => l === layer || linked.has(l.id));
    // A layer drawn from its stored pixels would keep the old content: refuse, do not skip it.
    for (const l of affected) {
      const why = unrenderable(l);
      if (why) throw new Error(`Cannot replace the content of "${l.selector}": ${why}`);
    }
    const width = Math.round(smart.contentWidth);
    const height = Math.round(smart.contentHeight);
    if (width < 1 || height < 1) {
      throw new Error(`Cannot replace the content of "${layer.selector}": its size is unknown`);
    }
    const { raster, warnings } = await rasterizeSource(source, width, height, fit);

    linkDecodedImage(this.psd, smart.sourceId, raster);
    invalidateContent(this.psd, smart.sourceId);
    const ids = new Set(affected.map((l) => l.id));
    for (const l of affected) invalidateRender(l);
    // What was said about the old content no longer applies.
    this.psd.warnings = this.psd.warnings.filter(
      (w) =>
        !(
          w.layerId !== undefined &&
          ids.has(w.layerId) &&
          (w.code === "smart-object" || w.code === "embedded" || w.code === "source")
        ),
    );
    for (const { level, feature, detail } of warnings) {
      this.psd.warnings.push(createWarning("source", level, feature, layer, detail));
    }
    this.#raster = undefined;
    const replacement = {
      selector,
      affectedLayers: affected.map((l) => ({ id: l.id, selector: l.selector ?? `id:${l.id}` })),
    };
    this.#replacements.push(replacement);
    return replacement;
  }

  /**
   * Changes the color of a solid color fill layer. Its stored pixels are ignored from then on:
   * the layer is drawn from the new color, with its mask, opacity, clipping and blend mode.
   */
  setFillColor(selector: string, color: string): Replacement {
    if (this.#storedPixels) {
      throw new Error("Cannot recolor a fill layer when drawing stored pixels");
    }
    const layer = resolveFill(this.psd, selector);
    if (layer.fill?.type !== "color") {
      throw new Error(
        `Cannot recolor "${layer.name}": it is a ${layer.fill?.type ?? "unknown"} fill, only solid colors can change`,
      );
    }
    const hex = color.trim().toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(hex)) {
      throw new Error(`Cannot recolor "${layer.name}": "${color}" is not a #rrggbb color`);
    }
    layer.fill = { type: "color", color: hex, recolored: true };
    this.#raster = undefined;
    const replacement = {
      selector,
      affectedLayers: [{ id: layer.id, selector: `id:${layer.id}` }],
    };
    this.#replacements.push(replacement);
    return replacement;
  }

  /** Shows or hides any layer, group or not. A hidden group hides its children. */
  setVisible(selector: string, visible: boolean): void {
    resolveLayer(this.psd, selector).visible = visible;
    this.#raster = undefined;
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
    { format = /\.jpe?g$/i.test(path) ? "jpeg" : "png", width }: ExportOptions = {},
  ): Promise<ExportedFile> {
    // sharp writes an image to any extension: a PSD path would be overwritten with a PNG.
    if (/\.ps[bd]$/i.test(path)) throw new Error(`refusing to write an image over a PSD: ${path}`);
    await writeImage(path, this.render(), { format, width });
    const outWidth = width ?? this.psd.width;
    const height = Math.round((this.psd.height * outWidth) / this.psd.width);
    return { path, format, width: outWidth, height };
  }

  report(): DocumentReport {
    return buildReport(this.psd, this.render(), this.#replacements, {
      storedPixels: this.#storedPixels,
    });
  }
}

export interface ExportOptions {
  format?: "png" | "jpeg";
  width?: number;
}

export interface ExportedFile {
  path: string;
  format: "png" | "jpeg";
  width: number;
  height: number;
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
