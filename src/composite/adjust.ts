import type { AdjustmentLayer, CurvesAdjustmentChannel } from "ag-psd";
import { toSrgb } from "../psd/color.ts";
import { adjustmentData } from "../psd/pixels.ts";
import { lum, setLum } from "./blend.ts";
import type { Layer } from "../psd/model.ts";

/** Adjusts the colors of `row[xa..xb)` (straight RGBA floats) in place. Alpha is untouched. */
export type RowAdjustment = (row: Float32Array, xa: number, xb: number) => void;

type AdjustmentOfType<T extends AdjustmentLayer["type"]> = Extract<AdjustmentLayer, { type: T }>;

/** Adjustments the compositor draws. Vibrance and photo filter are not documented: they are approximated. */
export const ADJUSTMENTS: {
  [T in "curves" | "vibrance" | "photo filter"]: {
    level: "exact" | "approximate";
    build: (data: AdjustmentOfType<T>) => RowAdjustment;
  };
} = {
  curves: { level: "exact", build: (d) => curves(d.channels, d.values) },
  vibrance: { level: "approximate", build: (d) => vibrance(d.vibrance ?? 0, d.saturation ?? 0) },
  "photo filter": {
    level: "approximate",
    build: (d) => photoFilter(d.color && toSrgb(d.color), d.density ?? 0, !!d.preserveLuminosity),
  },
};

/** `undefined` when the layer is not an adjustment layer the compositor knows. */
export function adjustmentOf(layer: Layer): RowAdjustment | undefined {
  const data = adjustmentData(layer);
  if (data?.type === "curves") return ADJUSTMENTS.curves.build(data);
  if (data?.type === "vibrance") return ADJUSTMENTS.vibrance.build(data);
  if (data?.type === "photo filter") return ADJUSTMENTS["photo filter"].build(data);
  return undefined;
}

/**
 * Mixes each pixel toward its product with the filter color, by density. With `preserveLuminosity`
 * the result gets the luminance of the original pixel back. A color the reader cannot convert is
 * a no-op.
 */
export function photoFilter(
  filter: [number, number, number] | undefined,
  density: number,
  preserveLuminosity: boolean,
): RowAdjustment {
  const mixed = new Float32Array(3);
  const kept = new Float32Array(3);
  return (row, xa, xb) => {
    if (!filter) return;
    for (let x = xa; x < xb; x++) {
      const i = x * 4;
      for (let c = 0; c < 3; c++) {
        const v = row[i + c]!;
        mixed[c] = v + (v * filter[c]! - v) * density;
      }
      if (preserveLuminosity) setLum(mixed, lum(row[i]!, row[i + 1]!, row[i + 2]!), kept);
      row.set(preserveLuminosity ? kept : mixed, i);
    }
  };
}

/**
 * Photoshop stores the composite RGB curve first, then red, green and blue. Each channel goes
 * through its own curve, then through the composite one (the order only matters for curves that
 * are not monotonic).
 */
function curves(channels: CurvesAdjustmentChannel[] = [], values?: number[][]): RowAdjustment {
  const lut = (index: number) =>
    values?.[index]?.length === 256
      ? Float32Array.from(values[index]!, (v) => v / 255)
      : curveLut(channels[index] ?? []);
  const master = lut(0);
  const perChannel = [1, 2, 3].map((c) => lut(c));
  return (row, xa, xb) => {
    for (let x = xa; x < xb; x++) {
      for (let c = 0; c < 3; c++) {
        const i = x * 4 + c;
        // Photoshop works on 8-bit values: a lookup on the rounded input matches its output.
        const own = perChannel[c]![Math.round(row[i]! * 255)]!;
        row[i] = master[Math.round(own * 255)]!;
      }
    }
  };
}

/**
 * A 256-entry table (values 0..1, quantized to 8 bits) for a curve given as points on the
 * 0..255 scale. Fewer than two points is the identity.
 */
export function curveLut(points: CurvesAdjustmentChannel): Float32Array {
  // Two points on the same input would divide by zero in the spline: the later one wins.
  const sorted = [...new Map(points.map((p) => [p.input, p])).values()].sort(
    (a, b) => a.input - b.input,
  );
  const lut = new Float32Array(256);
  if (sorted.length < 2) {
    for (let i = 0; i < 256; i++) lut[i] = i / 255;
    return lut;
  }
  const xs = sorted.map((p) => p.input);
  const ys = sorted.map((p) => p.output);
  const m = splineSecondDerivatives(xs, ys);
  let k = 0;
  for (let i = 0; i < 256; i++) {
    // Outside the first and last point the curve stays flat.
    let y: number;
    if (i <= xs[0]!) y = ys[0]!;
    else if (i >= xs[xs.length - 1]!) y = ys[ys.length - 1]!;
    else {
      while (xs[k + 1]! < i) k++;
      const h = xs[k + 1]! - xs[k]!;
      const a = (xs[k + 1]! - i) / h;
      const b = (i - xs[k]!) / h;
      y =
        a * ys[k]! +
        b * ys[k + 1]! +
        (((a ** 3 - a) * m[k]! + (b ** 3 - b) * m[k + 1]!) * h * h) / 6;
    }
    lut[i] = Math.round(Math.min(255, Math.max(0, y))) / 255;
  }
  return lut;
}

/** Second derivatives of the natural cubic spline through the points (tridiagonal solve). */
function splineSecondDerivatives(xs: number[], ys: number[]): number[] {
  const n = xs.length;
  const m = new Array<number>(n).fill(0);
  const u = new Array<number>(n).fill(0);
  for (let i = 1; i < n - 1; i++) {
    const sig = (xs[i]! - xs[i - 1]!) / (xs[i + 1]! - xs[i - 1]!);
    const p = sig * m[i - 1]! + 2;
    m[i] = (sig - 1) / p;
    const d =
      (ys[i + 1]! - ys[i]!) / (xs[i + 1]! - xs[i]!) - (ys[i]! - ys[i - 1]!) / (xs[i]! - xs[i - 1]!);
    u[i] = ((6 * d) / (xs[i + 1]! - xs[i - 1]!) - sig * u[i - 1]!) / p;
  }
  for (let i = n - 2; i >= 0; i--) m[i] = m[i]! * m[i + 1]! + u[i]!;
  return m;
}

/**
 * Approximation of Photoshop's vibrance, which is not documented. The gain on the distance of
 * each channel from the pixel's gray (its mean) is `vibrance / 100` weighted by `1 - saturation`,
 * so dull colors move most. Skin tones (orange hues) get half the gain. A negative vibrance
 * weights by the saturation instead, so vivid colors drop first. The separate saturation
 * control is a plain gain of `saturation / 100`. No oracle covers it: the three corpus files
 * that use it hide behind a "Delete this layer" cover. The reader warns that it is approximate.
 */
function vibrance(amount: number, saturation: number): RowAdjustment {
  return (row, xa, xb) => {
    for (let x = xa; x < xb; x++) {
      const i = x * 4;
      const r = row[i]!;
      const g = row[i + 1]!;
      const b = row[i + 2]!;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const sat = max > 0 ? (max - min) / max : 0;
      let gain = saturation / 100;
      gain += (amount / 100) * (amount >= 0 ? 1 - sat : sat) * (1 - 0.5 * skinWeight(r, g, b));
      const mean = (r + g + b) / 3;
      for (let c = 0; c < 3; c++) {
        // A gain below -1 would invert the colors around the gray: stop at no color.
        row[i + c] = Math.min(1, Math.max(0, mean + (row[i + c]! - mean) * Math.max(0, 1 + gain)));
      }
    }
  };
}

/** 1 around orange (hue 25 degrees), falling to 0 at 0 and 60 degrees. 0 for grays. */
function skinWeight(r: number, g: number, b: number): number {
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  if (delta === 0) return 0;
  const sector = max === r ? ((g - b) / delta + 6) % 6 : max === g ? (b - r) / delta + 2 : 4;
  const hue = 60 * sector;
  return Math.max(0, 1 - Math.abs(hue - 25) / 35);
}
