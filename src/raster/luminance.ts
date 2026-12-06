import { lum } from "../composite/blend.ts";
import { gaussianBlur } from "./blur.ts";
import type { Raster } from "./buffer.ts";

/**
 * Mean luminance (0..255) of `source`, weighted by its alpha and by the alphas of `coverages`,
 * rasters of the same size added together. `undefined` when the source is nowhere under them.
 */
export function meanLuminance(source: Raster, coverages: Raster[]): number | undefined {
  let sum = 0;
  let weight = 0;
  for (let p = 0; p < source.data.length; p += 4) {
    const covered = coverages.reduce((total, { data }) => total + data[p + 3]! / 255, 0);
    const w = (source.data[p + 3]! / 255) * covered;
    if (w === 0) continue;
    sum += lum(source.data[p]!, source.data[p + 1]!, source.data[p + 2]!) * w;
    weight += w;
  }
  return weight === 0 ? undefined : sum / weight;
}

/**
 * A displacement map from the luminance of `raster`: 128 (no movement) plus the luminance's
 * distance to `mean`, scaled by the alpha, then blurred with a Gaussian of deviation `blur`.
 * Outside the source, and wherever it sits at `mean`, the map is 128. The value is in the red and
 * green channels, the ones a displace filter reads.
 */
export function luminanceMap(
  raster: Raster,
  { blur, mean }: { blur: number; mean: number },
): Raster {
  const { width, height } = raster;
  const offset = new Float32Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const p = i * 4;
    const alpha = raster.data[p + 3]! / 255;
    offset[p] =
      alpha === 0
        ? 0
        : (lum(raster.data[p]!, raster.data[p + 1]!, raster.data[p + 2]!) - mean) * alpha;
  }
  gaussianBlur(offset, width, height, blur);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const p = i * 4;
    data[p] = data[p + 1] = data[p + 2] = 128 + offset[p]!;
    data[p + 3] = 255;
  }
  return { width, height, data };
}
