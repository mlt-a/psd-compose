import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Resvg } from "@resvg/resvg-js";
import sharp from "sharp";
import type { CreateRaw } from "sharp";
import type { WarningLevel } from "./psd/model.ts";
import type { Raster } from "./raster/buffer.ts";

function rawImage(raster: Raster, width?: number) {
  const pixels = Buffer.from(raster.data.buffer, raster.data.byteOffset, raster.data.byteLength);
  const image = sharp(pixels, { raw: { width: raster.width, height: raster.height, channels: 4 } });
  return width !== undefined && width !== raster.width ? image.resize({ width }) : image;
}

/** Writes a PNG or a JPEG (transparency flattened onto white), resized to `width` if given. */
export async function writeImage(
  path: string,
  raster: Raster,
  { format, width }: { format: "png" | "jpeg"; width?: number },
): Promise<void> {
  const image = rawImage(raster, width);
  if (format === "png") await image.png().toFile(path);
  else
    await image
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 92, chromaSubsampling: "4:4:4" })
      .toFile(path);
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

export type Fit = "contain" | "cover" | "stretch";

const SHARP_FIT = { contain: "contain", cover: "cover", stretch: "fill" } as const;

/** What the source loses when drawn. The caller names the layer. */
export interface SourceWarning {
  level: WarningLevel;
  feature: string;
  detail?: string;
}

export interface RasterizedSource {
  raster: Raster;
  warnings: SourceWarning[];
}

/**
 * Draws a replacement source at `width` by `height`. A source is a `#rrggbb` color, SVG text,
 * the path of an SVG, PNG or JPEG file, or the bytes of one of those files. Relative
 * `<image href>` in an SVG resolve from the folder of the SVG file, else from the working
 * directory.
 */
export async function rasterizeSource(
  source: string | Uint8Array,
  width: number,
  height: number,
  fit: Fit,
): Promise<RasterizedSource> {
  if (typeof source === "string" && /^#[0-9a-f]{6}$/i.test(source.trim())) {
    return { raster: solid(source.trim(), width, height), warnings: [] };
  }
  const baseDir =
    typeof source === "string" && !source.trimStart().startsWith("<")
      ? dirname(resolve(source))
      : process.cwd();
  const bytes =
    typeof source !== "string"
      ? source
      : source.trimStart().startsWith("<")
        ? Buffer.from(source)
        : await readFile(source);
  const format = sniffFormat(bytes);
  const isImage = format === "png" || format === "jpeg";
  const text = isImage ? "" : Buffer.from(bytes).toString("utf8");
  if (!isImage && !/<svg[\s>]/.test(text)) {
    throw new Error("the source is not a #rrggbb color, an SVG, a PNG or a JPEG image");
  }
  const svg = isImage ? undefined : drawSvg(text, width, height, fit, baseDir);
  const input = svg ? svg.pixels : bytes;
  const { data, info } = await sharp(input, svg && { raw: svg.raw })
    // Photos carry their orientation in EXIF: draw them as they are shown.
    .rotate()
    .ensureAlpha()
    .resize({
      width,
      height,
      fit: SHARP_FIT[fit],
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const raster = {
    width: info.width,
    height: info.height,
    data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength),
  };
  return { raster, warnings: svg?.warnings ?? [] };
}

function solid(hex: string, width: number, height: number): Raster {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set([r!, g!, b!, 255], i);
  return { width, height, data };
}

/**
 * Rasterizes an SVG at the scale the fit needs, so that it is drawn sharp and not enlarged
 * afterwards. System fonts are off: the result must not depend on the machine.
 */
function drawSvg(source: string, width: number, height: number, fit: Fit, baseDir: string) {
  const { text, missing } = anchorImages(source, baseDir);
  const font = { loadSystemFonts: false };
  const options = { font };
  const natural = new Resvg(text, options);
  const scale = {
    contain: Math.min(width / natural.width, height / natural.height),
    cover: Math.max(width / natural.width, height / natural.height),
    stretch: width / natural.width,
  }[fit];
  const target = Math.max(1, Math.round(natural.width * scale));
  const image = new Resvg(text, { ...options, fitTo: { mode: "width", value: target } }).render();
  const warnings: SourceWarning[] = /<text[\s>]/.test(text)
    ? [{ level: "unsupported", feature: "SVG text", detail: "convert it to paths" }]
    : [];
  for (const href of missing) {
    warnings.push({ level: "unsupported", feature: "SVG image not found", detail: href });
  }
  return {
    pixels: unpremultiply(image.pixels),
    raw: { width: image.width, height: image.height, channels: 4 } as CreateRaw,
    warnings,
  };
}

const IMAGE_HREF = /(<image\b[^>]*?\s(?:xlink:)?href\s*=\s*)(["'])(.*?)\2/gs;

/**
 * Makes the relative `<image href>` of an SVG absolute, from `baseDir`: resvg-js has no
 * resources directory option and would read them from the working directory. It draws nothing
 * for a file it cannot load and says nothing, so the hrefs that do not exist are returned.
 * Data, web and file URIs are left alone.
 */
function anchorImages(text: string, baseDir: string): { text: string; missing: string[] } {
  const missing = new Set<string>();
  const anchored = text.replace(IMAGE_HREF, (whole, head: string, quote: string, href: string) => {
    if (/^(data|https?|file):/i.test(href)) return whole;
    const path = resolve(baseDir, href);
    if (!existsSync(path)) missing.add(href);
    const escaped = path.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
    return `${head}${quote}${escaped}${quote}`;
  });
  return { text: anchored, missing: [...missing] };
}

/** resvg returns premultiplied RGBA. */
function unpremultiply(pixels: Buffer): Buffer {
  const out = Buffer.from(pixels);
  for (let i = 0; i < out.length; i += 4) {
    const a = out[i + 3]!;
    if (a === 0 || a === 255) continue;
    for (let c = 0; c < 3; c++) out[i + c] = Math.min(255, Math.round((out[i + c]! * 255) / a));
  }
  return out;
}
