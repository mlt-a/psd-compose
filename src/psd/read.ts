import { access, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { readPsd } from "ag-psd";
import type { Color, Layer as AgLayer, LayerEffectsInfo, PlacedLayer } from "ag-psd";
import "./ag-runtime.ts";
import { decodeImage, sniffFormat } from "../image-io.ts";
import type { Raster } from "../raster/buffer.ts";
import type { PerspectiveWarp } from "../smart-object/filters.ts";
import { meshGridOf } from "../smart-object/mesh.ts";
import type {
  Bounds,
  Layer,
  LayerKind,
  PsdDocument,
  Quad,
  SmartObjectInfo,
  Warning,
} from "./model.ts";
import {
  linkDecodedImage,
  linkEmbeddedDocument,
  linkLayer,
  linkDisplacementMap,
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

// What the compositor renders. Anything else is reported as a warning, never dropped silently.
// Smart objects are recomputed from their content through the mesh and the placement quad.
// Filters run on the render of the smart object, one after the other.
const SUPPORTED_BLEND_MODES = new Set<string>([
  "pass through",
  "normal",
  "darken",
  "multiply",
  "color burn",
  "linear burn",
  "darker color",
  "lighten",
  "screen",
  "color dodge",
  "linear dodge",
  "lighter color",
  "overlay",
  "soft light",
  "hard light",
  "vivid light",
  "linear light",
  "pin light",
  "hard mix",
  "difference",
  "exclusion",
  "subtract",
  "divide",
  "hue",
  "saturation",
  "color",
  "luminosity",
]);
const SUPPORTED_ADJUSTMENTS = new Set(["curves", "vibrance"]);
const SUPPORTED_EFFECTS = new Set(["patternOverlay"]);
const SUPPORTED_WARPS = new Set(["none", "custom"]);
export const SUPPORTED_FILTERS = new Set(["gaussian blur", "perspective warp", "displace"]);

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
      if (!path) return { layer, path, ok: false };
      if (!decode)
        return {
          layer,
          path,
          ok: await access(path).then(
            () => true,
            () => false,
          ),
        };
      const map = await loadMap(path);
      if (map) linkDisplacementMap(layer, map);
      return { layer, path, ok: !!map };
    }),
  );
  for (const { layer, path, ok } of results) {
    if (ok) continue;
    const where = path ? ` (no displacement map at ${path})` : "";
    const message = `unsupported: displace filter on "${layer.name}"${where}`;
    warn(doc.warnings, "filter", message, layer.id);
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
  const owners = new Map<string, Layer>();
  walkLayers(doc.layers, (layer) => {
    if (layer.smartObject && !owners.has(layer.smartObject.sourceId)) {
      owners.set(layer.smartObject.sourceId, layer);
    }
  });
  const found = await Promise.all(
    [...owners].map(async ([id, owner]): Promise<Warning[]> => {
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
        return embedded.warnings.map(({ message }) => ({
          code: "embedded",
          layerId: owner.id,
          message: `embedded in "${owner.name}": ${message}`,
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
    warn(warnings, "color-mode", `unsupported: ${colorMode} color mode`);
  }
  if (bitsPerChannel !== 8) {
    warn(warnings, "bit-depth", `unsupported: ${bitsPerChannel}-bit channels`);
  }

  let maxId = 0;
  walkLayers(raw.children ?? [], (layer) => {
    if (layer.id !== undefined && layer.id > maxId) maxId = layer.id;
  });
  let nextId = maxId + 1;
  const layers = normalize(raw.children ?? [], warnings, () => nextId++);

  assignSelectors(layers);
  markSharedSources(layers);
  const doc = { width: raw.width, height: raw.height, colorMode, bitsPerChannel, layers, warnings };
  linkPreview(doc, raw.imageData);
  linkPatterns(doc, raw.patterns);
  linkLinkedFiles(doc, raw.linkedFiles);
  warnPatternOverlays(doc, warnings);
  return doc;
}

/** The only place warnings are created. */
function warn(warnings: Warning[], code: string, message: string, layerId?: number): void {
  warnings.push({ code, message, ...(layerId !== undefined && { layerId }) });
}

function normalize(agLayers: AgLayer[], warnings: Warning[], newId: () => number): Layer[] {
  // ag-psd lists layers bottom to top, the layers panel top to bottom.
  return agLayers.toReversed().map((ag) => normalizeLayer(ag, warnings, newId));
}

function normalizeLayer(ag: AgLayer, warnings: Warning[], newId: () => number): Layer {
  const id = ag.id ?? newId();
  const name = ag.name ?? "";
  const kind = kindOf(ag);
  const bounds = boundsOf(ag);
  const maskBounds = ag.mask && boundsOf(ag.mask);
  const fill = ag.vectorFill;
  if (fill && fill.type !== "color") {
    warn(warnings, "fill", `unsupported: ${fill.type} fill on "${name}"`, id);
  }
  const adjustment = ag.adjustment?.type;
  if (adjustment && !SUPPORTED_ADJUSTMENTS.has(adjustment)) {
    warn(warnings, "adjustment", `unsupported: ${adjustment} adjustment on "${name}"`, id);
  }
  const smartObject =
    ag.placedLayer &&
    smartObjectOf(ag.placedLayer, name, id, warnings, ag.filterMask !== undefined);
  const children = ag.children && normalize(ag.children, warnings, newId);
  const effects = enabledEffects(ag.effects);

  for (const effect of effects) {
    if (!SUPPORTED_EFFECTS.has(effect)) {
      warn(warnings, "effect", `unsupported: ${effect} on "${name}"`, id);
    }
  }
  if (kind === "text") {
    warn(warnings, "text", `unsupported: text layer "${name}" (stored pixels used)`, id);
  }
  const vector = ag.vectorMask && !ag.vectorMask.disable ? ag.vectorMask : undefined;
  if (vector) warnVectorMask(vector, ag.mask, name, id, warnings);
  const blendMode = ag.blendMode ?? "normal";
  if (blendMode === "dissolve") {
    warn(warnings, "blend-mode", `approximate: dissolve blend on "${name}"`, id);
  } else if (!SUPPORTED_BLEND_MODES.has(blendMode)) {
    warn(warnings, "blend-mode", `unsupported: ${blendMode} blend on "${name}"`, id);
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
  return layer;
}

/** The overlay needs its tile in the document's pattern library, at scale 1 and angle 0. */
/** The compositor fills closed paths non-zero, at full density and without feather. */
function warnVectorMask(
  vector: NonNullable<AgLayer["vectorMask"]>,
  mask: AgLayer["mask"],
  name: string,
  id: number,
  warnings: Warning[],
): void {
  const causes = [
    vector.paths.some((p) => !p.open && p.fillRule === "even-odd") && "even-odd fill rule",
    vector.paths.some((p) => p.open) && "open path",
    (mask?.vectorMaskDensity ?? 1) !== 1 && "density",
    (mask?.vectorMaskFeather ?? 0) !== 0 && "feather",
  ].filter(Boolean);
  if (causes.length > 0) {
    warn(warnings, "vector-mask", `approximate: vector mask ${causes.join(", ")} on "${name}"`, id);
  }
}

function warnPatternOverlays(doc: PsdDocument, warnings: Warning[]): void {
  walkLayers(doc.layers, (layer) => {
    const overlay = patternOverlayData(layer);
    if (!overlay) return;
    const { id, name } = layer;
    // The overlay is painted on a layer's own pixels: a group has none.
    if (layer.children) {
      warn(warnings, "effect", `unsupported: pattern overlay on group "${name}"`, id);
    } else if (!overlay.pattern || !patternTile(doc, overlay.pattern.id)) {
      warn(warnings, "effect", `unsupported: pattern overlay without its pattern on "${name}"`, id);
    } else if ((overlay.scale ?? 1) !== 1 || (overlay.angle ?? 0) !== 0) {
      warn(warnings, "effect", `approximate: pattern overlay scale or angle on "${name}"`, id);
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
  if (!("r" in color)) return "unknown";
  return `#${[color.r, color.g, color.b]
    .map((v) =>
      Math.round(Math.min(255, Math.max(0, v)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function smartObjectOf(
  placed: PlacedLayer,
  name: string,
  layerId: number,
  warnings: Warning[],
  hasFilterMask: boolean,
): SmartObjectInfo {
  const points = placed.nonAffineTransform ?? placed.transform;
  const quad: Quad = [
    [points[0] ?? 0, points[1] ?? 0],
    [points[2] ?? 0, points[3] ?? 0],
    [points[4] ?? 0, points[5] ?? 0],
    [points[6] ?? 0, points[7] ?? 0],
  ];
  const style = placed.warp?.style ?? "none";
  const mesh = placed.warp?.customEnvelopeWarp?.meshPoints;
  const warp: SmartObjectInfo["warp"] = { style, ...(mesh && { meshPoints: mesh.length }) };
  if (!SUPPORTED_WARPS.has(style)) {
    warn(warnings, "warp", `unsupported: ${style} warp on "${name}"`, layerId);
  } else if (style === "custom" && !meshGridOf(placed.warp)) {
    warn(warnings, "warp", `unsupported: custom warp without a usable mesh on "${name}"`, layerId);
  } else if (placed.warp?.customEnvelopeWarp?.quiltSliceX?.length) {
    warn(warnings, "warp", `approximate: quilt warp slices on "${name}"`, layerId);
  }

  const filters = (placed.filter?.list ?? []).map((filter) => ({
    type: filter.type,
    enabled: filter.enabled && (placed.filter?.enabled ?? true),
  }));
  for (const filter of filters) {
    if (filter.enabled && !SUPPORTED_FILTERS.has(filter.type)) {
      warn(warnings, "filter", `unsupported: ${filter.type} smart filter on "${name}"`, layerId);
    }
  }
  if (hasFilterMask && placed.filter?.maskEnabled && filters.some((filter) => filter.enabled)) {
    warn(warnings, "filter", `approximate: smart filter mask ignored on "${name}"`, layerId);
  }
  for (const [i, filter] of (placed.filter?.list ?? []).entries()) {
    if (
      filters[i]!.enabled &&
      filter.type === "displace" &&
      filter.filter.displacementMap === "tile"
    ) {
      warn(warnings, "filter", `approximate: displace map tiling ignored on "${name}"`, layerId);
    }
    if (
      filters[i]!.enabled &&
      filter.type === "displace" &&
      filter.filter.undefinedAreas === "wrap around"
    ) {
      warn(warnings, "filter", `approximate: displace wrap around ignored on "${name}"`, layerId);
    }
    if (filters[i]!.enabled && filter.type === "perspective warp") {
      if (quadsArea(filter.filter) < PERSPECTIVE_COVERAGE * polygonArea(quad)) {
        const message = `approximate: perspective warp outside its quads on "${name}"`;
        warn(warnings, "filter", message, layerId);
      }
    }
  }

  return {
    sourceId: placed.id,
    contentWidth: placed.width ?? 0,
    contentHeight: placed.height ?? 0,
    quad,
    warp,
    filters,
    sharedWith: [],
  };
}

/** The source quads of a perspective warp must cover this share of the placement quad. */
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
