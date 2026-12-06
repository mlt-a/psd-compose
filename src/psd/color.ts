import type { Color } from "ag-psd";

// Bradford adaptation from the D50 white of Lab to the D65 white of sRGB, then XYZ to linear sRGB.
const D50_TO_LINEAR_SRGB = [
  [3.1338561, -1.6168667, -0.4906146],
  [-0.9787684, 1.9161415, 0.033454],
  [0.0719453, -0.2289914, 1.4052427],
] as const;
const D50_WHITE = [0.9642, 1, 0.82521] as const;

const unlab = (t: number) => (t ** 3 > 216 / 24389 ? t ** 3 : (116 * t - 16) / (24389 / 27));
const gamma = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/**
 * An ag-psd color as sRGB 0..1, or `undefined` for a color space that is not RGB or Lab.
 * ag-psd stores Lab as l in 0..1 and a, b in -1..1 (-128..127 once scaled back).
 */
export function toSrgb(color: Color): [number, number, number] | undefined {
  if ("r" in color) return [clamp01(color.r / 255), clamp01(color.g / 255), clamp01(color.b / 255)];
  if (!("l" in color)) return undefined;
  const a = color.a < 0 ? color.a * 128 : color.a * 127;
  const b = color.b < 0 ? color.b * 128 : color.b * 127;
  const fy = (color.l * 100 + 16) / 116;
  const xyz = [
    unlab(fy + a / 500) * D50_WHITE[0],
    unlab(fy) * D50_WHITE[1],
    unlab(fy - b / 200) * D50_WHITE[2],
  ];
  return D50_TO_LINEAR_SRGB.map((row) =>
    clamp01(gamma(clamp01(row[0] * xyz[0]! + row[1] * xyz[1]! + row[2] * xyz[2]!))),
  ) as [number, number, number];
}
