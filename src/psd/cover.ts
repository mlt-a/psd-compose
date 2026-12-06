import { createWarning } from "./model.ts";
import type { Layer, PsdDocument, Warning } from "./model.ts";
import { layerImage } from "./pixels.ts";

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

/** The topmost visible layer when it is a plain opaque layer covering the document. */
export function coveringLayer(doc: PsdDocument): Layer | undefined {
  const top = coverCandidate(doc);
  return top && isOpaque(top) ? top : undefined;
}

/** Whether the stored pixels of a layer are all opaque. Scans the whole layer. */
export function isOpaque(layer: Layer): boolean {
  const image = layerImage(layer);
  if (!image) return false;
  for (let i = 3; i < image.data.length; i += 4) if (image.data[i] !== 255) return false;
  return true;
}

/** A top layer that hides everything under it is a mock-up instruction layer: hide it by choice. */
export function coverWarning(doc: PsdDocument): Warning | undefined {
  const layer = coveringLayer(doc);
  if (!layer) return undefined;
  return createWarning(
    "cover",
    "notice",
    "covering layer",
    layer,
    `it hides the document: hide it with id:${layer.id}`,
  );
}
