import { readFile } from "node:fs/promises";
import { initializeCanvas, readPsd } from "ag-psd";
import type { Layer as AgLayer, LayerEffectsInfo, PlacedLayer, Psd } from "ag-psd";
import type { Bounds, Layer, LayerKind, PsdDocument, Quad, SmartObjectInfo } from "./model.ts";
import { assignSelectors, walkLayers } from "./selector.ts";

// ag-psd allocates 8-bit pixel buffers through a canvas. Node has none: plain arrays do the job.
initializeCanvas(
  () => {
    throw new Error("canvas is not available in Node");
  },
  // The DOM ImageData type is not in this project's libs.
  (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as never,
);

const COLOR_MODES = [
  "bitmap",
  "grayscale",
  "indexed",
  "rgb",
  "cmyk",
  "multichannel",
  "duotone",
  "lab",
];
const RGB_MODE = 3;

// What the engine renders. Anything else is reported as a warning, never dropped silently.
const SUPPORTED_ADJUSTMENTS = new Set(["curves", "vibrance"]);
const SUPPORTED_EFFECTS = new Set(["patternOverlay"]);
const SUPPORTED_WARPS = new Set(["none", "custom", "cylinder"]);
const SUPPORTED_FILTERS = new Set(["gaussian blur", "perspective warp", "displace"]);

export interface ReadOptions {
  /** Decode layer and composite pixels and embedded files. Inspection does not need them. */
  pixels?: boolean;
}

export async function readPsdFile(path: string, options: ReadOptions = {}): Promise<PsdDocument> {
  return parsePsd(await readFile(path), options);
}

export function parsePsd(data: Uint8Array, { pixels = true }: ReadOptions = {}): PsdDocument {
  const raw = readPsd(data, {
    useImageData: true,
    skipThumbnail: true,
    skipLayerImageData: !pixels,
    skipCompositeImageData: !pixels,
    skipLinkedFilesData: !pixels,
  });
  const warnings: string[] = [];
  const colorMode = COLOR_MODES[raw.colorMode ?? RGB_MODE] ?? "unknown";
  const bitsPerChannel = raw.bitsPerChannel ?? 8;
  if (raw.colorMode !== undefined && raw.colorMode !== RGB_MODE) {
    warnings.push(`unsupported: ${colorMode} color mode`);
  }
  if (bitsPerChannel !== 8) warnings.push(`unsupported: ${bitsPerChannel}-bit channels`);

  const used = new Set<number>();
  walkAg(raw.children ?? [], (layer) => {
    if (layer.id !== undefined) used.add(layer.id);
  });
  let nextId = Math.max(0, ...used) + 1;
  const layers = normalize(raw, raw.children ?? [], warnings, () => nextId++);

  assignSelectors(layers);
  markSharedSources(layers);
  return { width: raw.width, height: raw.height, colorMode, bitsPerChannel, layers, warnings, raw };
}

function walkAg(layers: AgLayer[], visit: (layer: AgLayer) => void): void {
  for (const layer of layers) {
    visit(layer);
    if (layer.children) walkAg(layer.children, visit);
  }
}

function normalize(
  psd: Psd,
  agLayers: AgLayer[],
  warnings: string[],
  newId: () => number,
): Layer[] {
  // ag-psd lists layers bottom to top, the layers panel top to bottom.
  return agLayers.toReversed().map((ag) => {
    const name = ag.name ?? "";
    const layer: Layer = {
      id: ag.id ?? newId(),
      name,
      kind: kindOf(ag),
      visible: !ag.hidden,
      blendMode: ag.blendMode ?? "normal",
      opacity: ag.opacity ?? 1,
      clipping: !!ag.clipping,
      vectorMask: !!ag.vectorMask && !ag.vectorMask.disable,
      effects: enabledEffects(ag.effects),
    };
    const bounds = boundsOf(ag);
    if (bounds) layer.bounds = bounds;
    if (ag.mask) {
      const maskBounds = boundsOf(ag.mask);
      layer.mask = {
        disabled: !!ag.mask.disabled,
        defaultColor: ag.mask.defaultColor ?? 0,
        ...(maskBounds && { bounds: maskBounds }),
      };
    }
    if (ag.vectorFill) {
      const fill = ag.vectorFill;
      layer.fill =
        fill.type === "color" ? { type: "color", color: hex(fill.color) } : { type: fill.type };
      if (fill.type !== "color") warnings.push(`unsupported: ${fill.type} fill on "${name}"`);
    }
    if (ag.adjustment) {
      layer.adjustment = ag.adjustment.type;
      if (!SUPPORTED_ADJUSTMENTS.has(ag.adjustment.type)) {
        warnings.push(`unsupported: ${ag.adjustment.type} adjustment on "${name}"`);
      }
    }
    if (ag.placedLayer) layer.smartObject = smartObjectOf(psd, ag.placedLayer, name, warnings);
    if (ag.children) layer.children = normalize(psd, ag.children, warnings, newId);

    for (const effect of layer.effects) {
      if (!SUPPORTED_EFFECTS.has(effect)) warnings.push(`unsupported: ${effect} on "${name}"`);
    }
    if (layer.kind === "text")
      warnings.push(`unsupported: text layer "${name}" (stored pixels used)`);
    if (layer.blendMode === "dissolve") warnings.push(`approximate: dissolve blend on "${name}"`);
    return layer;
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

function hex(color: object): string {
  const c = color as Record<string, number>;
  if (c.r === undefined || c.g === undefined || c.b === undefined) return "unknown";
  return `#${[c.r, c.g, c.b]
    .map((v) =>
      Math.round(Math.min(255, Math.max(0, v)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function smartObjectOf(
  psd: Psd,
  placed: PlacedLayer,
  name: string,
  warnings: string[],
): SmartObjectInfo {
  const points = placed.nonAffineTransform ?? placed.transform;
  const quad: Quad = [
    [points[0] ?? 0, points[1] ?? 0],
    [points[2] ?? 0, points[3] ?? 0],
    [points[4] ?? 0, points[5] ?? 0],
    [points[6] ?? 0, points[7] ?? 0],
  ];
  const style = placed.warp?.style ?? "none";
  const warp: SmartObjectInfo["warp"] = { style };
  const mesh = placed.warp?.customEnvelopeWarp?.meshPoints;
  if (mesh) warp.meshPoints = mesh.length;
  if (!SUPPORTED_WARPS.has(style)) warnings.push(`unsupported: ${style} warp on "${name}"`);

  const filters = (placed.filter?.list ?? []).map((filter) => ({
    type: filter.type,
    enabled: filter.enabled && (placed.filter?.enabled ?? true),
  }));
  for (const filter of filters) {
    if (!SUPPORTED_FILTERS.has(filter.type)) {
      warnings.push(`unsupported: ${filter.type} smart filter on "${name}"`);
    }
  }

  const info: SmartObjectInfo = {
    sourceId: placed.id,
    contentWidth: placed.width ?? 0,
    contentHeight: placed.height ?? 0,
    quad,
    warp,
    filters,
    sharedWith: [],
  };
  const sourceName = psd.linkedFiles?.find((file) => file.id === placed.id)?.name;
  if (sourceName) info.sourceName = sourceName;
  return info;
}

function markSharedSources(layers: Layer[]): void {
  const bySource = new Map<string, Layer[]>();
  walkLayers(layers, (layer) => {
    if (!layer.smartObject) return;
    const group = bySource.get(layer.smartObject.sourceId) ?? [];
    group.push(layer);
    bySource.set(layer.smartObject.sourceId, group);
  });
  for (const group of bySource.values()) {
    for (const layer of group) {
      layer.smartObject!.sharedWith = group.filter((other) => other !== layer).map((o) => o.id);
    }
  }
}
