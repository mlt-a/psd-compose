import type { Layer as AgLayer, PixelData } from "ag-psd";
import type { Layer, PsdDocument } from "./model.ts";

// The normalized model carries no pixels. They stay on the ag-psd nodes, reached through these
// links, so the model stays serializable and nothing holds the whole parse tree.
const layers = new WeakMap<Layer, AgLayer>();
const previews = new WeakMap<PsdDocument, PixelData>();

export function linkLayer(layer: Layer, ag: AgLayer): void {
  layers.set(layer, ag);
}

export function linkPreview(doc: PsdDocument, preview: PixelData | undefined): void {
  if (preview) previews.set(doc, preview);
}

/** Straight RGBA pixels of a layer, positioned at `layer.bounds`. */
export function layerImage(layer: Layer): PixelData | undefined {
  return layers.get(layer)?.imageData;
}

/** Mask pixels (the value is in the red channel), positioned at `layer.mask.bounds`. */
export function maskImage(layer: Layer): PixelData | undefined {
  return layers.get(layer)?.mask?.imageData;
}

/** The flattened composite stored by Photoshop, when the file has one. */
export function previewImage(doc: PsdDocument): PixelData | undefined {
  return previews.get(doc);
}
