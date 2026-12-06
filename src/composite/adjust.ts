import type {
  AdjustmentLayer,
  ColorBalanceValues,
  CurvesAdjustmentChannel,
  HueSaturationAdjustment,
  HueSaturationAdjustmentChannel,
  LevelsAdjustmentChannel,
} from "ag-psd";
import { toSrgb } from "../psd/color.ts";
import { adjustmentData } from "../psd/pixels.ts";
import { lum, setLum } from "./blend.ts";
import type { Layer } from "../psd/model.ts";

/** Adjusts the colors of `row[xa..xb)` (straight RGBA floats) in place. Alpha is untouched. */
export type RowAdjustment = (row: Float32Array, xa: number, xb: number) => void;

type AdjustmentOfType<T extends AdjustmentLayer["type"]> = Extract<AdjustmentLayer, { type: T }>;

/**
 * Adjustments the compositor draws. Vibrance, photo filter, hue/saturation and color balance are
 * not documented: they are approximated. Hue/saturation is approximate for every layer, not only
 * the ones with range channels, because the master saturation curve is not verified either.
 */
export const ADJUSTMENTS: {
  [T in "curves" | "levels" | "vibrance" | "photo filter" | "hue/saturation" | "color balance"]: {
    level: "exact" | "approximate";
    build: (data: AdjustmentOfType<T>) => RowAdjustment;
  };
} = {
  curves: { level: "exact", build: (d) => curves(d.channels, d.values) },
  levels: { level: "exact", build: (d) => levels(d.channels) },
  vibrance: { level: "approximate", build: (d) => vibrance(d.vibrance ?? 0, d.saturation ?? 0) },
  "photo filter": {
    level: "approximate",
    build: (d) => photoFilter(d.color && toSrgb(d.color), d.density ?? 0, !!d.preserveLuminosity),
  },
  "hue/saturation": { level: "approximate", build: (d) => hueSaturation(d) },
  "color balance": {
    level: "approximate",
    build: (d) => colorBalance([d.shadows, d.midtones, d.highlights], !!d.preserveLuminosity),
  },
};

/** `undefined` when the layer is not an adjustment layer the compositor knows. */
export function adjustmentOf(layer: Layer): RowAdjustment | undefined {
  const data = adjustmentData(layer);
  const entry = data && ADJUSTMENTS[data.type as keyof typeof ADJUSTMENTS];
  return entry?.build(data as never);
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

/**
 * Photoshop stores the composite record first, then red, green and blue. Each channel goes
 * through its own record, then through the composite one (the same order as curves). A record
 * maps the input from `shadowInput..highlightInput` to 0..1, raises it to `1 / midtoneInput`
 * (the gamma, above 1 brightens) and maps it to `shadowOutput..highlightOutput`. Absent records
 * are the identity.
 */
function levels(channels: LevelsAdjustmentChannel[] = []): RowAdjustment {
  const master = levelsLut(channels[0]);
  const perChannel = [1, 2, 3].map((c) => levelsLut(channels[c]));
  return (row, xa, xb) => {
    for (let x = xa; x < xb; x++) {
      for (let c = 0; c < 3; c++) {
        const i = x * 4 + c;
        const own = perChannel[c]![Math.round(row[i]! * 255)]!;
        row[i] = master[Math.round(own * 255)]!;
      }
    }
  };
}

function levelsLut(channel?: LevelsAdjustmentChannel): Float32Array {
  const c = channel ?? {
    shadowInput: 0,
    highlightInput: 255,
    shadowOutput: 0,
    highlightOutput: 255,
    midtoneInput: 1,
  };
  const span = Math.max(c.highlightInput - c.shadowInput, 1);
  const gamma = c.midtoneInput > 0 ? c.midtoneInput : 1;
  return Float32Array.from({ length: 256 }, (_, i) => {
    const t = Math.min(1, Math.max(0, (i - c.shadowInput) / span)) ** (1 / gamma);
    const out = c.shadowOutput + t * (c.highlightOutput - c.shadowOutput);
    return Math.min(255, Math.max(0, out)) / 255;
  });
}

const HUE_RANGES = ["reds", "yellows", "greens", "cyans", "blues", "magentas"] as const;

/**
 * Approximation of Photoshop's Hue/Saturation, whose algorithm is not documented. The pixel goes
 * through HSL. The hue shifts by `hue` degrees, the saturation is scaled by `1 + saturation / 100`
 * (capped at 1) and the lightness blends toward white (positive) or black (negative) by
 * `lightness / 100`. The master values add up with those of the six color ranges, each weighted
 * by the pixel's hue: 1 between `b` and `c`, falling linearly to 0 at `a` and `d`. With
 * `colorize` the pixel keeps only its luminance: the hue and saturation are the colorization
 * ones, and the lightness blends as above.
 */
function hueSaturation(d: HueSaturationAdjustment): RowAdjustment {
  const ranges = HUE_RANGES.flatMap((name) => {
    const r = d[name];
    return r && (r.hue || r.saturation || r.lightness) ? [r] : [];
  });
  const master = d.master ?? { hue: 0, saturation: 0, lightness: 0 };
  const color = d.colorization ?? { hue: 0, saturation: 0, lightness: 0 };
  const rgb = new Float32Array(3);
  return (row, xa, xb) => {
    for (let x = xa; x < xb; x++) {
      const i = x * 4;
      const r = row[i]!;
      const g = row[i + 1]!;
      const b = row[i + 2]!;
      let [h, s, l] = rgbToHsl(r, g, b);
      if (d.colorize) {
        h = color.hue;
        s = color.saturation / 100;
        l = lightened(lum(r, g, b), color.lightness / 100);
      } else {
        let hue = master.hue;
        let sat = master.saturation;
        let light = master.lightness;
        for (const range of ranges) {
          const w = rangeWeight(h, range);
          hue += w * range.hue;
          sat += w * range.saturation;
          light += w * range.lightness;
        }
        h += hue;
        s = Math.min(1, s * Math.max(0, 1 + sat / 100));
        l = lightened(l, light / 100);
      }
      hslToRgb(h, s, l, rgb);
      row.set(rgb, i);
    }
  };
}

/** Lightness `l` blended toward white by `amount` when positive, toward black when negative. */
const lightened = (l: number, amount: number) =>
  amount >= 0 ? l + (1 - l) * amount : l * (1 + amount);

/** Weight of a hue (degrees) in a color range: 1 from `b` to `c`, linear to 0 at `a` and `d`. */
function rangeWeight(hue: number, { a, b, c, d }: HueSaturationAdjustmentChannel): number {
  const mod = (v: number) => ((v % 360) + 360) % 360;
  const t = mod(hue - b);
  const plateau = mod(c - b);
  if (t <= plateau) return 1;
  const after = t - plateau;
  const fadeOut = mod(d - c);
  if (after < fadeOut) return 1 - after / fadeOut;
  const before = 360 - t;
  const fadeIn = mod(b - a);
  return before < fadeIn ? 1 - before / fadeIn : 0;
}

/** Hue in degrees (0..360), saturation and lightness in 0..1. */
function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const l = (max + min) / 2;
  if (delta === 0) return [0, 0, l];
  const s = delta / (1 - Math.abs(2 * l - 1));
  const sector =
    max === r ? ((g - b) / delta + 6) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return [60 * sector, s, l];
}

function hslToRgb(hue: number, s: number, l: number, out: Float32Array): void {
  const h = (((hue % 360) + 360) % 360) / 60;
  const chroma = (1 - Math.abs(2 * l - 1)) * s;
  const x = chroma * (1 - Math.abs((h % 2) - 1));
  const m = l - chroma / 2;
  const sector = Math.floor(h);
  const [r, g, b] = [
    [chroma, x, 0],
    [x, chroma, 0],
    [0, chroma, x],
    [0, x, chroma],
    [x, 0, chroma],
    [chroma, 0, x],
  ][sector % 6]!;
  out[0] = r! + m;
  out[1] = g! + m;
  out[2] = b! + m;
}

/** A slider at 100 moves a channel by this much (0..1 scale) where its tone range weighs 1. */
const BALANCE_REACH = 0.5;

/**
 * Approximation of Photoshop's Color Balance, whose algorithm is not public. The luminance of
 * the pixel weighs three overlapping tone ranges: shadows below a third, highlights above two
 * thirds, midtones between, each with a linear 0.25 wide transition. Red, green and blue move by
 * `BALANCE_REACH * slider / 100` times the weight (cyan-red, magenta-green and yellow-blue,
 * where the second name is the positive side). With `preserveLuminosity` the result gets the
 * luminance of the original pixel back.
 */
function colorBalance(
  tones: (ColorBalanceValues | undefined)[],
  preserveLuminosity: boolean,
): RowAdjustment {
  const ramp = (v: number) => Math.min(1, Math.max(0, v / 0.25 + 0.5));
  const sliders = tones.map((v) => [v?.cyanRed ?? 0, v?.magentaGreen ?? 0, v?.yellowBlue ?? 0]);
  const shifted = new Float32Array(3);
  const kept = new Float32Array(3);
  return (row, xa, xb) => {
    for (let x = xa; x < xb; x++) {
      const i = x * 4;
      const l = lum(row[i]!, row[i + 1]!, row[i + 2]!);
      const weights = [ramp(1 / 3 - l), ramp(l - 1 / 3) * ramp(2 / 3 - l), ramp(l - 2 / 3)];
      for (let c = 0; c < 3; c++) {
        let shift = 0;
        for (let t = 0; t < 3; t++) shift += weights[t]! * sliders[t]![c]!;
        shifted[c] = row[i + c]! + (BALANCE_REACH * shift) / 100;
      }
      if (preserveLuminosity) {
        setLum(shifted, l, kept);
      } else {
        for (let c = 0; c < 3; c++) kept[c] = Math.min(1, Math.max(0, shifted[c]!));
      }
      row.set(kept, i);
    }
  };
}
