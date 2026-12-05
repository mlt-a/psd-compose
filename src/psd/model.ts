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

export interface Warning {
  /** Stable machine-readable category, for example `fill` or `warp`. */
  code: string;
  /** The layer the warning is about, when there is one. */
  layerId?: number;
  message: string;
}

export interface PsdDocument {
  width: number;
  height: number;
  colorMode: string;
  bitsPerChannel: number;
  /** Top to bottom. */
  layers: Layer[];
  warnings: Warning[];
}
