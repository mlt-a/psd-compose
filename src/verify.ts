import { composeBands } from "./composite/compose.ts";
import { layerImage, previewImage } from "./psd/pixels.ts";
import type { PsdDocument, Warning } from "./psd/model.ts";

export interface DocumentVerification {
  /** False when the file stores no usable flattened preview to compare with. */
  available: boolean;
  /** Why the comparison says little: a blank preview, or one top layer hiding all the others. */
  caveat?: string;
  /** PSNR in dB over premultiplied RGB. `null` when the render is identical. */
  psnr: number | null;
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
export function verifyDocument(doc: PsdDocument): DocumentVerification {
  const missing = missingFeatures(doc.warnings);
  if (doc.bitsPerChannel !== 8) {
    const caveat = `${doc.bitsPerChannel}-bit documents are not rendered`;
    return { available: false, caveat, psnr: null, maxError: 0, pixels: 0, missing };
  }
  const preview = previewImage(doc);
  if (!preview) return { available: false, psnr: null, maxError: 0, pixels: 0, missing };
  // Some files store a blank white composite instead of the real one.
  if (isUniform(preview.data)) {
    const caveat = "the stored preview is blank";
    return { available: false, caveat, psnr: null, maxError: 0, pixels: 0, missing };
  }

  let squares = 0;
  let maxError = 0;
  let pixels = 0;
  composeBands(doc, (band) => {
    for (let i = 0; i < band.width * band.rows; i++) {
      const p = (band.y0 * band.width + i) * 4;
      const a = band.data[i * 4 + 3]!;
      const refAlpha = preview.data[p + 3]! / 255;
      if (a <= 0 && refAlpha <= 0) continue;
      pixels++;
      for (let c = 0; c < 3; c++) {
        const ours = Math.round(band.data[i * 4 + c]! * 255);
        const error = Math.abs(ours - preview.data[p + c]! * refAlpha);
        squares += error * error;
        if (error > maxError) maxError = error;
      }
    }
  });
  const mse = pixels > 0 ? squares / (pixels * 3) : 0;
  const psnr = mse === 0 ? null : 10 * Math.log10((255 * 255) / mse);
  const cover = coveringLayer(doc);
  const caveat =
    doc.layers.length === 0
      ? "the file has no layers, the preview is the image itself"
      : cover && `the opaque top layer "${cover}" hides every other layer`;
  return { available: true, ...(caveat && { caveat }), psnr, maxError, pixels, missing };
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
