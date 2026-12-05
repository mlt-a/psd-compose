/** Full-width horizontal strip of premultiplied RGBA, values 0..1 in encoded sRGB. */
export interface Band {
  width: number;
  /** First document row of the strip. */
  y0: number;
  rows: number;
  data: Float32Array;
}

/** 8-bit straight RGBA image. */
export interface Raster {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export const BAND_ROWS = 256;

export function createBand(width: number, y0: number, rows: number): Band {
  return { width, y0, rows, data: new Float32Array(width * rows * 4) };
}

/** Writes the band into `raster` as straight 8-bit RGBA. */
export function storeBand(band: Band, raster: Raster): void {
  const { data, width, rows, y0 } = band;
  const out = raster.data;
  let o = y0 * width * 4;
  for (let i = 0; i < width * rows * 4; i += 4, o += 4) {
    const a = data[i + 3]!;
    if (a <= 0) continue;
    out[o] = (data[i]! / a) * 255;
    out[o + 1] = (data[i + 1]! / a) * 255;
    out[o + 2] = (data[i + 2]! / a) * 255;
    out[o + 3] = a * 255;
  }
}
