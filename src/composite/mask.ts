import { maskImage } from "../psd/pixels.ts";
import type { Layer } from "../psd/model.ts";

/** A layer mask ready to be read row by row. Outside its pixels it has a constant value. */
export interface MaskPlane {
  left: number;
  top: number;
  width: number;
  height: number;
  data: ArrayLike<number>;
  /** Distance between two pixels in `data`: the ag-psd mask is RGBA, a feathered one is gray. */
  stride: 1 | 4;
  /** Maps a stored value (0..255) to the final mask value, with density applied. */
  lut: Float32Array;
  /** Stored value outside the plane. */
  outside: number;
}

/** `undefined` when the layer has no mask or the mask is disabled. */
export function buildMask(layer: Layer): MaskPlane | undefined {
  const { mask } = layer;
  if (!mask || mask.disabled) return undefined;
  // Density d pulls the mask towards fully visible: 1 - d * (1 - v).
  const lut = Float32Array.from({ length: 256 }, (_, v) => 1 - mask.density * (1 - v / 255));
  const image = mask.bounds ? maskImage(layer) : undefined;
  const plane: MaskPlane = image
    ? {
        left: mask.bounds!.left,
        top: mask.bounds!.top,
        width: image.width,
        height: image.height,
        data: image.data,
        stride: 4,
        lut,
        outside: mask.defaultColor,
      }
    : {
        left: 0,
        top: 0,
        width: 0,
        height: 0,
        data: [],
        stride: 1,
        lut,
        outside: mask.defaultColor,
      };
  return mask.feather > 0 && image ? feather(plane, mask.feather) : plane;
}

/** Multiplies the alpha of `row[xa..xb)` (straight RGBA floats) by the mask values of row `y`. */
export function applyMask(plane: MaskPlane, y: number, row: Float32Array, xa: number, xb: number) {
  const outside = plane.lut[plane.outside]!;
  const inRow = y >= plane.top && y < plane.top + plane.height;
  const base = (y - plane.top) * plane.width;
  for (let x = xa; x < xb; x++) {
    const px = x - plane.left;
    const factor =
      inRow && px >= 0 && px < plane.width
        ? plane.lut[plane.data[(base + px) * plane.stride]!]!
        : outside;
    row[x * 4 + 3] = row[x * 4 + 3]! * factor;
  }
}

// Photoshop's feather is a gaussian blur. Three box blurs approximate it. The radius-to-sigma
// ratio is an estimate: the corpus is the judge.
function feather(plane: MaskPlane, radius: number): MaskPlane {
  const sigma = radius / 2;
  const r = Math.max(1, Math.round((Math.sqrt(4 * sigma * sigma + 1) - 1) / 2));
  const margin = 3 * r + 1;
  const width = plane.width + 2 * margin;
  const height = plane.height + 2 * margin;
  const values = new Float32Array(width * height).fill(plane.outside);
  for (let y = 0; y < plane.height; y++) {
    for (let x = 0; x < plane.width; x++) {
      values[(y + margin) * width + x + margin] = plane.data[(y * plane.width + x) * plane.stride]!;
    }
  }
  for (let pass = 0; pass < 3; pass++) {
    boxBlur(values, width, height, r, true);
    boxBlur(values, width, height, r, false);
  }
  const data = Uint8Array.from(values, (v) => Math.round(v));
  return {
    ...plane,
    left: plane.left - margin,
    top: plane.top - margin,
    width,
    height,
    data,
    stride: 1,
  };
}

/** Sliding-window mean of radius `r` over every row (or column) of the plane, edges clamped. */
function boxBlur(
  values: Float32Array,
  width: number,
  height: number,
  r: number,
  horizontal: boolean,
): void {
  const step = horizontal ? 1 : width;
  const length = horizontal ? width : height;
  const lines = horizontal ? height : width;
  const line = new Float32Array(length);
  const size = 2 * r + 1;
  for (let l = 0; l < lines; l++) {
    const start = horizontal ? l * width : l;
    for (let i = 0; i < length; i++) line[i] = values[start + i * step]!;
    let sum = 0;
    for (let i = -r; i <= r; i++) sum += line[Math.min(length - 1, Math.max(0, i))]!;
    for (let i = 0; i < length; i++) {
      values[start + i * step] = sum / size;
      sum += line[Math.min(length - 1, i + r + 1)]! - line[Math.max(0, i - r)]!;
    }
  }
}
