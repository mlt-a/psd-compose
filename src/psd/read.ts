import { access, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { readPsd } from "ag-psd";
import type {
  Color,
  Layer as AgLayer,
  LayerEffectBevel,
  LayerEffectsInfo,
  PlacedLayer,
} from "ag-psd";
import "./ag-runtime.ts";
import { decodeImage, sniffFormat } from "../image-io.ts";
import type { Raster } from "../raster/buffer.ts";
import { ADJUSTMENTS } from "../composite/adjust.ts";
import { RENDERED_BLEND_MODES } from "../composite/blend.ts";
import { RENDERED_EFFECTS } from "../composite/effects.ts";
import { NO_DISPLACEMENT_MAP } from "../smart-object/filters.ts";
import type { PerspectiveWarp } from "../smart-object/filters.ts";
import { renderIssues } from "../smart-object/render.ts";
import { toSrgb } from "./color.ts";
import { createWarning, layerLabel } from "./model.ts";
import type {
  Bounds,
  Layer,
  LayerKind,
  PsdDocument,
  Quad,
  SmartObjectInfo,
  Warning,
  WarningLevel,
} from "./model.ts";
import {
  linkDecodedImage,
  linkEmbeddedDocument,
  linkLayer,
  linkDisplacementMap,
  noteDisplacementMap,
  linkLinkedFiles,
  linkPatterns,
  linkPreview,
  linkedFileData,
  patternOverlayData,
  patternTile,
  placedData,
  previewImage,
} from "./pixels.ts";
import { assignSelectors, walkLayers } from "./selector.ts";

// PSD color mode codes. They are not contiguous: 5 and 6 are unassigned.
const COLOR_MODES: Record<number, string> = {
  0: "bitmap",
  1: "grayscale",
  2: "indexed",
  3: "rgb",
  4: "cmyk",
  7: "multichannel",
  8: "duotone",
  9: "lab",
};
const RGB_MODE = 3;

export interface ReadOptions {
  /** Decode layer and composite pixels and embedded files. Inspection does not need them. */
  pixels?: boolean;
  /**
   * File read by displace filters. Without it, the reader looks for the file the filter names
   * next to the PSD, since a displace filter stores a path and no pixels.
   */
  displacementMap?: string;
}

export async function readPsdFile(path: string, options: ReadOptions = {}): Promise<PsdDocument> {
  const doc = parsePsd(await readFile(path), options);
  if (options.pixels !== false) {
    await decodeImageContents(doc, path, options.displacementMap);
  } else {
    await loadDisplacementMaps(doc, path, options.displacementMap, false);
  }
  return doc;
}

/** With `decode` off, only checks that the map file exists: inspection does not need its pixels. */
async function loadDisplacementMaps(
  doc: PsdDocument,
  psdPath: string,
  explicit: string | undefined,
  decode: boolean,
): Promise<void> {
  const layers: Layer[] = [];
  walkLayers(doc.layers, (layer) => {
    if (layer.smartObject?.filters.some((f) => f.enabled && f.type === "displace")) {
      layers.push(layer);
    }
  });
  const results = await Promise.all(
    layers.map(async (layer) => {
      const list = placedData(layer)?.filter?.list ?? [];
      const enabled = layer.smartObject?.filters;
      const named = list.find((f, i) => f.type === "displace" && enabled?.[i]?.enabled);
      // The stored path is a Windows path from the author's machine: keep the file name.
      const stored = named?.type === "displace" ? named.filter.displacementFile?.path : undefined;
      const path =
        explicit ?? (stored && join(dirname(psdPath), basename(stored.replace(/\\/g, "/"))));
      if (!path) return { layer, path, detail: undefined };
      const exists = await access(path).then(
        () => true,
        () => false,
      );
      if (!exists) return { layer, path, detail: `no file at ${path}` };
      if (!decode) {
        noteDisplacementMap(layer);
        return { layer, path, detail: undefined };
      }
      const map = await loadMap(path);
      if (map) linkDisplacementMap(layer, map);
      return { layer, path, detail: map ? undefined : `not readable: ${path}` };
    }),
  );
  for (const { layer, path, detail } of results) {
    if (!path || detail) {
      // The layer keeps its stored pixels: what was said about drawing it no longer applies.
      doc.warnings = doc.warnings.filter(
        (w) =>
          !(
            w.layerId === layer.id &&
            w.level === "approximate" &&
            (w.code === "filter" || w.code === "warp")
          ),
      );
      const { code, feature } = NO_DISPLACEMENT_MAP;
      doc.warnings.push(createWarning(code, "stored", feature, layer, detail));
    }
  }
}

/** The flattened image of a PSD, PNG or JPEG file, or `undefined` when it cannot be read. */
async function loadMap(path: string): Promise<Raster | undefined> {
  try {
    const data = await readFile(path);
    const format = sniffFormat(data);
    if (format === "psd") {
      const image = previewImage(parsePsd(data));
      // Only 8-bit maps: a deeper one is not read.
      if (image?.data instanceof Uint8ClampedArray) {
        return { width: image.width, height: image.height, data: image.data };
      }
      return undefined;
    }
    if (format === "png" || format === "jpeg") return await decodeImage(data);
  } catch {
    // Reported by the caller, with the path.
  }
  return undefined;
}

/**
 * PNG and JPEG contents decode asynchronously, so the sync compositor finds them ready. Embedded
 * PSDs are parsed here too, to reach the images they embed in turn. Their warnings go up to the
 * layer that embeds them. Displacement maps are looked up next to the top-level PSD, nested ones
 * included.
 */
async function decodeImageContents(
  doc: PsdDocument,
  psdPath: string,
  explicitMap: string | undefined,
): Promise<void> {
  const sources = new Map<string, Layer[]>();
  walkLayers(doc.layers, (layer) => {
    if (layer.smartObject) {
      const id = layer.smartObject.sourceId;
      sources.set(id, [...(sources.get(id) ?? []), layer]);
    }
  });
  const found = await Promise.all(
    [...sources].map(async ([id, layers]): Promise<Warning[]> => {
      const owner = layers[0]!;
      const data = linkedFileData(doc, id);
      const format = data && sniffFormat(data);
      if (!data) return [];
      if (format === "psd") {
        // A file that does not parse is reported when the layer is rendered.
        let embedded: PsdDocument;
        try {
          embedded = parsePsd(data);
        } catch {
          return [];
        }
        linkEmbeddedDocument(doc, id, embedded);
        await decodeImageContents(embedded, psdPath, explicitMap);
        // Its content is not drawn when every layer keeps its stored pixels.
        if (layers.every((layer) => renderIssues(layer).length > 0)) return [];
        return embedded.warnings.map(({ level, feature, message }) => ({
          code: "embedded",
          level,
          feature,
          layerId: owner.id,
          message: `embedded in "${layerLabel(owner)}": ${message}`,
        }));
      }
      if (format !== "png" && format !== "jpeg") return [];
      // A file that does not decode is reported when the layer is rendered.
      const raster = await decodeImage(data).catch(() => undefined);
      if (raster) linkDecodedImage(doc, id, raster);
      return [];
    }),
  );
  doc.warnings.push(...found.flat());
  await loadDisplacementMaps(doc, psdPath, explicitMap, true);
}

export function parsePsd(data: Uint8Array, { pixels = true }: ReadOptions = {}): PsdDocument {
  const raw = readPsd(data, {
    useImageData: true,
    skipThumbnail: true,
    skipLayerImageData: !pixels,
    skipCompositeImageData: !pixels,
    skipLinkedFilesData: !pixels,
  });
  const warnings: Warning[] = [];
  const colorMode = COLOR_MODES[raw.colorMode ?? RGB_MODE] ?? "unknown";
  const bitsPerChannel = raw.bitsPerChannel ?? 8;
  if (raw.colorMode !== undefined && raw.colorMode !== RGB_MODE) {
    warnings.push(createWarning("color-mode", "unsupported", `${colorMode} color mode`));
  }
  if (bitsPerChannel !== 8) {
    warnings.push(createWarning("bit-depth", "unsupported", `${bitsPerChannel}-bit channels`));
  }

  let maxId = 0;
  walkLayers(raw.children ?? [], (layer) => {
    if (layer.id !== undefined && layer.id > maxId) maxId = layer.id;
  });
  let nextId = maxId + 1;
  const noted: Noted[] = [];
  const layers = normalize(raw.children ?? [], noted, () => nextId++);

  assignSelectors(layers);
  markSharedSources(layers);
  const doc = {
    width: raw.width,
    height: raw.height,
    colorMode,
    bitsPerChannel,
    globalAngle: raw.imageResources?.globalAngle ?? 120,
    globalAltitude: raw.imageResources?.globalAltitude ?? 30,
    layers,
    warnings,
  };
  linkPreview(doc, raw.imageData);
  linkPatterns(doc, raw.patterns);
  linkLinkedFiles(doc, raw.linkedFiles);
  warnPatternOverlays(doc, noted);
  // Messages name the selector, which exists only now.
  const byId = new Map<number, Layer>();
  walkLayers(layers, (layer) => byId.set(layer.id, layer));
  for (const { code, level, feature, layerId, detail } of noted) {
    warnings.push(createWarning(code, level, feature, byId.get(layerId), detail));
  }
  return doc;
}

/** A warning about a layer, whose message waits for the layer's selector. */
type Noted = Required<Omit<Warning, "message">> & { detail?: string };

/** Notes a warning about a layer. */
function warn(
  noted: Noted[],
  code: string,
  level: WarningLevel,
  feature: string,
  layerId: number,
  detail?: string,
): void {
  noted.push({ code, level, feature, layerId, ...(detail && { detail }) });
}

function normalize(agLayers: AgLayer[], noted: Noted[], newId: () => number): Layer[] {
  // ag-psd lists layers bottom to top, the layers panel top to bottom.
  return agLayers.toReversed().map((ag) => normalizeLayer(ag, noted, newId));
}

function normalizeLayer(ag: AgLayer, noted: Noted[], newId: () => number): Layer {
  const id = ag.id ?? newId();
  const name = ag.name ?? "";
  const kind = kindOf(ag);
  const bounds = boundsOf(ag);
  const maskBounds = ag.mask && boundsOf(ag.mask);
  const fill = ag.vectorFill;
  if (fill && fill.type !== "color") {
    warn(noted, "fill", "unsupported", `${fill.type} fill`, id);
  }
  const adjustment = ag.adjustment?.type;
  const rendered = adjustment && ADJUSTMENTS[adjustment as keyof typeof ADJUSTMENTS]?.level;
  if (
    ag.adjustment?.type === "photo filter" &&
    ag.adjustment.color &&
    !toSrgb(ag.adjustment.color)
  ) {
    // The filter draws nothing: its color is neither RGB nor Lab.
    const color = ag.adjustment.color;
    const space =
      "c" in color ? "CMYK" : "h" in color ? "HSB" : "fr" in color ? "FRGB" : "grayscale";
    warn(noted, "adjustment", "unsupported", "photo filter adjustment", id, `${space} color`);
  } else if (adjustment && rendered !== "exact") {
    warn(noted, "adjustment", rendered ?? "unsupported", `${adjustment} adjustment`, id);
  }
  const smartObject = ag.placedLayer && smartObjectOf(ag.placedLayer);
  const children = ag.children && normalize(ag.children, noted, newId);
  const effects = enabledEffects(ag.effects);

  for (const effect of effects) {
    if (!RENDERED_EFFECTS.has(effect)) warn(noted, "effect", "unsupported", effect, id);
  }
  if (effects.includes("bevel")) warnBevel(ag.effects!.bevel!, kind, id, noted);
  if (kind === "text") warn(noted, "text", "stored", "text layer", id);
  if (ag.mask && !ag.mask.disabled && maskBounds && (ag.mask.userMaskFeather ?? 0) > 0) {
    // The feather is a blur whose radius-to-sigma ratio is estimated, not measured.
    warn(noted, "mask", "approximate", "mask feather", id);
  }
  const vector = ag.vectorMask && !ag.vectorMask.disable ? ag.vectorMask : undefined;
  if (vector) warnVectorMask(vector, ag.mask, id, noted);
  const blendMode = ag.blendMode ?? "normal";
  if (blendMode === "dissolve") {
    warn(noted, "blend-mode", "approximate", "dissolve blend", id);
  } else if (!RENDERED_BLEND_MODES.has(blendMode)) {
    warn(noted, "blend-mode", "unsupported", `${blendMode} blend`, id);
  }
  const layer: Layer = {
    id,
    name,
    kind,
    visible: !ag.hidden,
    blendMode,
    opacity: ag.opacity ?? 1,
    fillOpacity: ag.fillOpacity ?? 1,
    clipping: !!ag.clipping,
    blendClippedElements: ag.blendClippendElements ?? true,
    vectorMask: !!ag.vectorMask && !ag.vectorMask.disable,
    effects,
    ...(bounds && { bounds }),
    ...(ag.mask && {
      mask: {
        disabled: !!ag.mask.disabled,
        defaultColor: ag.mask.defaultColor ?? 0,
        density: ag.mask.userMaskDensity ?? 1,
        feather: ag.mask.userMaskFeather ?? 0,
        ...(maskBounds && { bounds: maskBounds }),
      },
    }),
    ...(fill && {
      fill: fill.type === "color" ? { type: "color", color: hex(fill.color) } : { type: fill.type },
    }),
    ...(adjustment && { adjustment }),
    ...(smartObject && { smartObject }),
    ...(children && { children }),
  };
  linkLayer(layer, ag);
  if (smartObject) warnSmartObject(layer, ag, noted);
  return layer;
}

/** The compositor fills closed paths non-zero, at full density and without feather. */
function warnVectorMask(
  vector: NonNullable<AgLayer["vectorMask"]>,
  mask: AgLayer["mask"],
  layerId: number,
  noted: Noted[],
): void {
  const causes = [
    vector.paths.some((p) => !p.open && p.fillRule === "even-odd") && "even-odd fill rule",
    vector.paths.some((p) => p.open) && "open path",
    (mask?.vectorMaskDensity ?? 1) !== 1 && "density",
    (mask?.vectorMaskFeather ?? 0) !== 0 && "feather",
  ].filter(Boolean);
  if (causes.length > 0) {
    warn(noted, "vector-mask", "approximate", `vector mask ${causes.join(", ")}`, layerId);
  }
}

/**
 * A bevel is drawn but not measured against Photoshop. It is drawn without what it ignores: a
 * chisel soft edge as chisel hard, the gloss contour as linear, no shape contour, no texture.
 */
function warnBevel(bevel: LayerEffectBevel, kind: LayerKind, layerId: number, noted: Noted[]) {
  // Effects are drawn from a layer's own pixels: a group and an adjustment have none.
  if (kind === "group" || kind === "adjustment") {
    warn(
      noted,
      "effect",
      "unsupported",
      `bevel and emboss of ${kind === "group" ? "a group" : "an adjustment layer"}`,
      layerId,
    );
    return;
  }
  // The stroke it would follow is not drawn.
  if (bevel.style === "stroke emboss") {
    warn(noted, "effect", "unsupported", "stroke emboss", layerId);
    return;
  }
  warn(noted, "effect", "approximate", "bevel and emboss", layerId);
  const causes = [
    bevel.technique === "chisel soft" && "chisel soft",
    bevel.contour && !bevel.contour.curve.every((p) => p.x === p.y) && "gloss contour",
    bevel.useShape && "contour",
    bevel.useTexture && "texture",
  ].filter(Boolean);
  if (causes.length > 0) {
    warn(noted, "effect", "approximate", `bevel and emboss ${causes.join(", ")}`, layerId);
  }
}

/** The overlay needs its tile in the document's pattern library, at scale 1 and angle 0. */
function warnPatternOverlays(doc: PsdDocument, noted: Noted[]): void {
  walkLayers(doc.layers, (layer) => {
    const overlay = patternOverlayData(layer);
    if (!overlay) return;
    // The overlay is painted on a layer's own pixels: a group has none.
    if (layer.children) {
      warn(noted, "effect", "unsupported", "pattern overlay of a group", layer.id);
    } else if (!overlay.pattern || !patternTile(doc, overlay.pattern.id)) {
      warn(noted, "effect", "unsupported", "pattern overlay without its pattern", layer.id);
    } else if ((overlay.scale ?? 1) !== 1 || (overlay.angle ?? 0) !== 0) {
      warn(noted, "effect", "approximate", "pattern overlay scale or angle", layer.id);
    }
  });
}

function kindOf(ag: AgLayer): LayerKind {
  if (ag.children) return "group";
  if (ag.placedLayer) return "smart-object";
  if (ag.adjustment) return "adjustment";
  if (ag.vectorFill) return "fill";
  if (ag.text) return "text";
  return "pixel";
}

function boundsOf(source: {
  left?: number;
  top?: number;
  right?: number;
  bottom?: number;
}): Bounds | undefined {
  const { left = 0, top = 0, right = 0, bottom = 0 } = source;
  return right > left && bottom > top ? { left, top, right, bottom } : undefined;
}

function enabledEffects(effects: LayerEffectsInfo | undefined): string[] {
  if (!effects || effects.disabled) return [];
  return Object.entries(effects)
    .filter(([key]) => key !== "disabled" && key !== "scale")
    .filter(([, value]) => {
      const items: { enabled?: boolean }[] = Array.isArray(value) ? value : [value];
      return items.some((item) => item.enabled !== false);
    })
    .map(([key]) => key);
}

function hex(color: Color): string {
  const rgb = toSrgb(color);
  if (!rgb) return "unknown";
  return `#${rgb
    .map((v) =>
      Math.round(v * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function smartObjectOf(placed: PlacedLayer): SmartObjectInfo {
  const points = placed.nonAffineTransform ?? placed.transform;
  const quad: Quad = [
    [points[0] ?? 0, points[1] ?? 0],
    [points[2] ?? 0, points[3] ?? 0],
    [points[4] ?? 0, points[5] ?? 0],
    [points[6] ?? 0, points[7] ?? 0],
  ];
  const style = placed.warp?.style ?? "none";
  const mesh = placed.warp?.customEnvelopeWarp?.meshPoints;
  const filters = (placed.filter?.list ?? []).map((filter) => ({
    type: filter.type,
    enabled: filter.enabled && (placed.filter?.enabled ?? true),
  }));
  return {
    sourceId: placed.id,
    contentWidth: placed.width ?? 0,
    contentHeight: placed.height ?? 0,
    quad,
    warp: { style, ...(mesh && { meshPoints: mesh.length }) },
    filters,
    sharedWith: [],
  };
}

/**
 * A smart object the engine cannot recompute keeps its stored pixels: each reason is a warning.
 * Otherwise, the warnings name what the render approximates.
 */
function warnSmartObject(layer: Layer, ag: AgLayer, noted: Noted[]): void {
  const issues = renderIssues(layer);
  for (const { code, feature } of issues) warn(noted, code, "stored", feature, layer.id);
  if (issues.length > 0) return;
  const placed = ag.placedLayer!;
  const smart = layer.smartObject!;
  if (smart.warp.style === "cylinder") {
    warn(noted, "warp", "approximate", "cylinder warp", layer.id);
  }
  const filters = smart.filters;
  if (placed.warp?.customEnvelopeWarp?.quiltSliceX?.length) {
    warn(noted, "warp", "approximate", "quilt warp slices", layer.id);
  }
  if (ag.filterMask && placed.filter?.maskEnabled && filters.some((filter) => filter.enabled)) {
    warn(noted, "filter", "approximate", "smart filter mask ignored", layer.id);
  }
  for (const [i, filter] of (placed.filter?.list ?? []).entries()) {
    if (!filters[i]!.enabled) continue;
    if (filter.type === "displace" && filter.filter.displacementMap === "tile") {
      warn(noted, "filter", "approximate", "displace map tiling ignored", layer.id);
    }
    if (filter.type === "displace" && filter.filter.undefinedAreas === "wrap around") {
      warn(noted, "filter", "approximate", "displace wrap around ignored", layer.id);
    }
    if (
      filter.type === "perspective warp" &&
      quadsArea(filter.filter) < PERSPECTIVE_COVERAGE * polygonArea(smart.quad)
    ) {
      warn(noted, "filter", "approximate", "perspective warp outside its quads", layer.id);
    }
  }
}

/** The source quads of a perspective warp must cover this share of the placement quad. See docs/fidelity.md. */
const PERSPECTIVE_COVERAGE = 0.99;

function polygonArea(points: readonly (readonly [number, number])[]): number {
  let twice = 0;
  for (const [i, [x, y]] of points.entries()) {
    const [nx, ny] = points[(i + 1) % points.length]!;
    twice += x * ny - nx * y;
  }
  return Math.abs(twice) / 2;
}

function quadsArea({ quads, vertices }: PerspectiveWarp): number {
  let total = 0;
  for (const indices of quads) {
    const area = polygonArea(
      indices.map((i) => [vertices[i]?.x.value ?? NaN, vertices[i]?.y.value ?? NaN]),
    );
    if (Number.isFinite(area)) total += area;
  }
  return total;
}

function markSharedSources(layers: Layer[]): void {
  const bySource = new Map<string, { layer: Layer; smartObject: SmartObjectInfo }[]>();
  walkLayers(layers, (layer) => {
    const { smartObject } = layer;
    if (!smartObject) return;
    const group = bySource.get(smartObject.sourceId) ?? [];
    group.push({ layer, smartObject });
    bySource.set(smartObject.sourceId, group);
  });
  for (const group of bySource.values()) {
    for (const { layer, smartObject } of group) {
      smartObject.sharedWith = group
        .filter((other) => other.layer !== layer)
        .map((o) => o.layer.id);
    }
  }
}
