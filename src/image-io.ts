import sharp from "sharp";
import type { Raster } from "./raster/buffer.ts";

/** Writes a PNG, optionally scaled down to `width` (aspect ratio kept). */
export async function writePng(path: string, raster: Raster, width?: number): Promise<void> {
  const pixels = Buffer.from(raster.data.buffer, raster.data.byteOffset, raster.data.byteLength);
  let image = sharp(pixels, {
    raw: { width: raster.width, height: raster.height, channels: 4 },
  });
  if (width !== undefined && width !== raster.width) image = image.resize({ width });
  await image.png().toFile(path);
}
