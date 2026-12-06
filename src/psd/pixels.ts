import type {
  AdjustmentLayer,
  Layer as AgLayer,
  LayerEffectBevel,
  LayerEffectPatternOverlay,
  LayerEffectsInfo,
  LayerVectorMask,
  LinkedFile,
  PatternInfo,
  PixelData,
  PlacedLayer,
} from "ag-psd";
import type { Raster } from "../raster/buffer.ts";
import type { Layer, PsdDocument } from "./model.ts";

// The normalized model carries no pixels. They stay on the ag-psd nodes, reached through these
// links, so the model stays serializable and nothing holds the whole parse tree.
const layers = new WeakMap<Layer, AgLayer>();
const previews = new WeakMap<PsdDocument, PixelData>();
const patterns = new WeakMap<PsdDocument, Map<string, PatternInfo>>();

const linkedFiles = new WeakMap<PsdDocument, Map<string, LinkedFile>>();
const decodedImages = new WeakMap<PsdDocument, Map<string, Raster>>();
const embeddedDocuments = new WeakMap<PsdDocument, Map<string, PsdDocument>>();
const displacementMaps = new WeakMap<Layer, Raster>();
/** Layers whose displacement map was found: inspection checks the file without decoding it. */
const foundMaps = new WeakSet<Layer>();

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

/** A layer effect when it is enabled, and the layer's effects too. */
function enabledEffect<K extends "patternOverlay" | "bevel">(
  layer: Layer,
  key: K,
): LayerEffectsInfo[K] | undefined {
  const effects = layers.get(layer)?.effects;
  const effect = effects?.[key];
  return effects && !effects.disabled && effect?.enabled !== false ? effect : undefined;
}

export function patternOverlayData(layer: Layer): LayerEffectPatternOverlay | undefined {
  return enabledEffect(layer, "patternOverlay");
}

export function bevelData(layer: Layer): LayerEffectBevel | undefined {
  return enabledEffect(layer, "bevel");
}

export function linkLinkedFiles(doc: PsdDocument, list: LinkedFile[] | undefined): void {
  if (list) linkedFiles.set(doc, new Map(list.map((file) => [file.id, file])));
}

/** The embedded file of a smart object source, as stored in the PSD. */
export function linkedFileData(doc: PsdDocument, sourceId: string): Uint8Array | undefined {
  return linkedFiles.get(doc)?.get(sourceId)?.data;
}

/** PNG and JPEG decode asynchronously: the reader does it up front and keeps the result here. */
export function linkDecodedImage(doc: PsdDocument, sourceId: string, raster: Raster): void {
  const images = decodedImages.get(doc) ?? new Map<string, Raster>();
  images.set(sourceId, raster);
  decodedImages.set(doc, images);
}

/** Drops the stored pixels of a layer, so that it is drawn from its model (a recolored fill). */
export function forgetLayerImage(layer: Layer): void {
  const ag = layers.get(layer);
  if (ag) delete ag.imageData;
}

export function decodedImage(doc: PsdDocument, sourceId: string): Raster | undefined {
  return decodedImages.get(doc)?.get(sourceId);
}

/** An embedded PSD is parsed up front too, so that its own PNG and JPEG contents are decoded. */
export function linkEmbeddedDocument(doc: PsdDocument, sourceId: string, embedded: PsdDocument) {
  const documents = embeddedDocuments.get(doc) ?? new Map<string, PsdDocument>();
  documents.set(sourceId, embedded);
  embeddedDocuments.set(doc, documents);
}

export function embeddedDocument(doc: PsdDocument, sourceId: string): PsdDocument | undefined {
  return embeddedDocuments.get(doc)?.get(sourceId);
}

/** The smart object placement: warp, transforms and content size. */
export function placedData(layer: Layer): PlacedLayer | undefined {
  return layers.get(layer)?.placedLayer;
}

/** The map a layer's displace filter reads: not embedded in the PSD, so the reader loads it. */
export function linkDisplacementMap(layer: Layer, map: Raster): void {
  displacementMaps.set(layer, map);
  foundMaps.add(layer);
}

export function displacementMap(layer: Layer): Raster | undefined {
  return displacementMaps.get(layer);
}

export function noteDisplacementMap(layer: Layer): void {
  foundMaps.add(layer);
}

export function hasDisplacementMap(layer: Layer): boolean {
  return foundMaps.has(layer);
}

/**
 * A displacement: `map` is stretched over the canvas, the scales are in percent (100 moves a
 * pixel by up to 128 px).
 */
export interface Displacement {
  map: Raster;
  horizontalScale: number;
  verticalScale: number;
}

/** Displacements added by `--displace`, applied after the filters of the file. */
const addedDisplaces = new WeakMap<Layer, Displacement>();

export function linkAddedDisplace(layer: Layer, added: Displacement | undefined): void {
  if (added) addedDisplaces.set(layer, added);
  else addedDisplaces.delete(layer);
}

export function addedDisplace(layer: Layer): Displacement | undefined {
  return addedDisplaces.get(layer);
}
