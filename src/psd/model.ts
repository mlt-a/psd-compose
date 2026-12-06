import type { BlendMode } from "ag-psd";

export interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

type Point = readonly [x: number, y: number];

/** Document-space corners in the order top-left, top-right, bottom-right, bottom-left. */
export type Quad = readonly [Point, Point, Point, Point];

export type LayerKind = "group" | "smart-object" | "fill" | "adjustment" | "text" | "pixel";

export interface MaskInfo {
  /** Absent when the mask has no pixels: only `defaultColor` applies. */
  bounds?: Bounds;
  disabled: boolean;
  /** Value outside the mask bounds: 0 (hidden) or 255 (visible). */
  defaultColor: number;
  /** 0..1. 1 leaves the mask as painted, lower values pull it towards fully visible. */
  density: number;
  /** Feather radius in pixels. */
  feather: number;
}

export interface FilterInfo {
  type: string;
  enabled: boolean;
}

export interface SmartObjectInfo {
  /** Identifier of the embedded content. Layers that share it are linked. */
  sourceId: string;
  contentWidth: number;
  contentHeight: number;
  quad: Quad;
  warp: { style: string; meshPoints?: number };
  filters: FilterInfo[];
  /** Ids of the other smart objects that share the same content. */
  sharedWith: number[];
}

export interface Layer {
  id: number;
  name: string;
  /** Unique handle for smart objects (`name`, `name#n` or `id:<n>`). */
  selector?: string;
  kind: LayerKind;
  visible: boolean;
  bounds?: Bounds;
  blendMode: BlendMode;
  /** 0..1 */
  opacity: number;
  /** 0..1. Scales the layer pixels but not its effects. */
  fillOpacity: number;
  clipping: boolean;
  /** For a clipping base: blend the clipped layers as a group with the base's blend mode. */
  blendClippedElements: boolean;
  mask?: MaskInfo;
  vectorMask: boolean;
  /** Enabled layer effects, by name. */
  effects: string[];
  fill?: { type: string; color?: string };
  adjustment?: string;
  smartObject?: SmartObjectInfo;
  /** Top to bottom, as in the Photoshop layers panel. */
  children?: Layer[];
}

/**
 * - `unsupported`: ignored, so the render is wrong where it shows.
 * - `stored`: drawn from the pixels Photoshop stored. Right as it stands.
 * - `approximate`: drawn, close to Photoshop but not the same.
 * - `notice`: not about rendering, for example a layer that hides the rest.
 */
export type WarningLevel = "unsupported" | "stored" | "approximate" | "notice";

export interface Warning {
  /** Stable machine-readable category, for example `fill` or `warp`. */
  code: string;
  level: WarningLevel;
  /** What the warning is about, without the layer: `cylinder warp`, `dropShadow`. */
  feature: string;
  /** The layer the warning is about, when there is one. */
  layerId?: number;
  message: string;
}

const LEVEL_LABELS: Record<WarningLevel, string> = {
  unsupported: "unsupported",
  stored: "stored pixels",
  approximate: "approximate",
  notice: "notice",
};

export function isHexColor(text: string): boolean {
  return /^#[0-9a-f]{6}$/i.test(text);
}

/** The error text for `rrggbb` given without its `#`: it names the color the caller meant. */
export function missingHashHint(text: string): string | undefined {
  const bare = text.trim();
  return /^[0-9a-f]{6}$/i.test(bare) ? `"${bare}" looks like a color: write "#${bare}"` : undefined;
}

/** What messages call a layer: its selector, or its name before selectors exist. */
export function layerLabel(layer: { name: string; selector?: string }): string {
  return layer.selector ?? layer.name;
}

/**
 * Builds a warning, so that every message reads `<level>: <feature> on "<layer>" (<detail>)`.
 */
export function createWarning(
  code: string,
  level: WarningLevel,
  feature: string,
  layer?: { id: number; name: string; selector?: string },
  detail?: string,
): Warning {
  const on = layer ? ` on "${layerLabel(layer)}"` : "";
  const message = `${LEVEL_LABELS[level]}: ${feature}${on}${detail ? ` (${detail})` : ""}`;
  return { code, level, feature, ...(layer && { layerId: layer.id }), message };
}

/** Adds `warning` unless the same message is already there for the same layer: bands repeat it. */
export function addWarningOnce(doc: PsdDocument, warning: Warning): void {
  if (!doc.warnings.some((w) => w.layerId === warning.layerId && w.message === warning.message)) {
    doc.warnings.push(warning);
  }
}

export interface PsdDocument {
  width: number;
  height: number;
  colorMode: string;
  bitsPerChannel: number;
  /** Degrees: the light of layer effects that use the global light. */
  globalAngle: number;
  globalAltitude: number;
  /** Top to bottom. */
  layers: Layer[];
  warnings: Warning[];
}
