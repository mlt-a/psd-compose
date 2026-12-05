import type {
  AdjustmentLayer,
  Layer as AgLayer,
  LayerEffectPatternOverlay,
  LayerVectorMask,
  PatternInfo,
  PixelData,
} from "ag-psd";
import type { Layer, PsdDocument } from "./model.ts";

// The normalized model carries no pixels. They stay on the ag-psd nodes, reached through these
// links, so the model stays serializable and nothing holds the whole parse tree.
const layers = new WeakMap<Layer, AgLayer>();
const previews = new WeakMap<PsdDocument, PixelData>();
const patterns = new WeakMap<PsdDocument, Map<string, PatternInfo>>();

export function linkLayer(layer: Layer, ag: AgLayer): void {
  layers.set(layer, ag);
}

export function linkPreview(doc: PsdDocument, preview: PixelData | undefined): void {
  if (preview) previews.set(doc, preview);
}

export function linkPatterns(doc: PsdDocument, list: PatternInfo[] | undefined): void {
  if (list) patterns.set(doc, new Map(list.map((pattern) => [pattern.id, pattern])));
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

/** A tile of the document's pattern library: straight RGBA, `bounds.w` by `bounds.h`. */
export function patternTile(doc: PsdDocument, id: string): PatternInfo | undefined {
  return patterns.get(doc)?.get(id);
}

export function adjustmentData(layer: Layer): AdjustmentLayer | undefined {
  return layers.get(layer)?.adjustment;
}

/** The layer's enabled vector mask paths. */
export function vectorMaskData(layer: Layer): LayerVectorMask | undefined {
  const mask = layers.get(layer)?.vectorMask;
  return mask && !mask.disable ? mask : undefined;
}

/** The pattern overlay effect when it is enabled. */
export function patternOverlayData(layer: Layer): LayerEffectPatternOverlay | undefined {
  const ag = layers.get(layer);
  const overlay = ag?.effects?.patternOverlay;
  return ag?.effects && !ag.effects.disabled && overlay?.enabled !== false ? overlay : undefined;
}
