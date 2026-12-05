import sharp from "sharp";
import type { Raster } from "./raster/buffer.ts";

/** Writes a PNG, optionally resized to `width` (aspect ratio kept). */
export async function writePng(path: string, raster: Raster, width?: number): Promise<void> {
  const pixels = Buffer.from(raster.data.buffer, raster.data.byteOffset, raster.data.byteLength);
  let image = sharp(pixels, {
    raw: { width: raster.width, height: raster.height, channels: 4 },
  });
  if (width !== undefined && width !== raster.width) image = image.resize({ width });
  await image.png().toFile(path);
}

export type ImageFormat = "psd" | "png" | "jpeg";

/** Identifies an embedded file by its first bytes. */
export function sniffFormat(data: Uint8Array): ImageFormat | undefined {
  const text = (from: number, length: number) =>
    Buffer.from(data.subarray(from, from + length)).toString("latin1");
  if (text(0, 4) === "8BPS") return "psd";
  if (text(1, 3) === "PNG") return "png";
  if (data[0] === 0xff && data[1] === 0xd8) return "jpeg";
  return undefined;
}

/** Decodes a PNG or JPEG to straight 8-bit RGBA. */
export async function decodeImage(data: Uint8Array): Promise<Raster> {
  const { data: pixels, info } = await sharp(data)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const bytes = new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  return { width: info.width, height: info.height, data: bytes };
}
