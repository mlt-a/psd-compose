import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Resvg } from "@resvg/resvg-js";
import sharp from "sharp";
import type { CreateRaw } from "sharp";
import { placementSvg } from "./placement.ts";
import type { Placement } from "./placement.ts";
import { isHexColor, missingHashHint } from "./psd/model.ts";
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
  { format, width, quality = 92 }: { format: "png" | "jpeg"; width?: number; quality?: number },
): Promise<void> {
  const image = rawImage(raster, width);
  if (format === "png") await image.png().toFile(path);
  else
    await image
      .flatten({ background: "#ffffff" })
      .jpeg({ quality, chromaSubsampling: "4:4:4" })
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

/** A replacement source, read and parsed once, then drawn at each size it is needed. */
export interface LoadedSource {
  color?: string;
  /** PNG or JPEG bytes. */
  image?: Uint8Array;
  /** Relative `<image href>` already made absolute. `width` and `height`: its natural size. */
  svg?: { text: string; width: number; height: number };
  warnings: SourceWarning[];
}

/**
 * Reads a replacement source: a `#rrggbb` color, SVG text, the path of an SVG, PNG or JPEG file,
 * or the bytes of one of those files. Relative `<image href>` in an SVG resolve from the folder
 * of the SVG file, else from the working directory.
 */
export async function loadSource(source: string | Uint8Array): Promise<LoadedSource> {
  if (typeof source === "string" && isHexColor(source.trim())) {
    return { color: source.trim(), warnings: [] };
  }
  const path = typeof source === "string" && !source.trimStart().startsWith("<") ? source : "";
  const hint = path && !existsSync(path) ? missingHashHint(path) : undefined;
  if (hint) throw new Error(hint);
  const bytes =
    typeof source !== "string" ? source : path ? await readFile(path) : Buffer.from(source);
  const format = sniffFormat(bytes);
  if (format === "png" || format === "jpeg") return { image: bytes, warnings: [] };
  const text = Buffer.from(bytes).toString("utf8");
  if (!/<svg[\s>]/.test(text)) {
    throw new Error("the source is not a #rrggbb color, an SVG, a PNG or a JPEG image");
  }
  return loadSvg(text, path ? dirname(resolve(path)) : process.cwd());
}

/** A logo to place: where to read it and its own size. */
export interface PlacedLogo {
  href: string;
  width: number;
  height: number;
  /** What the logo's own source says: the wrapper that places it cannot see it. */
  warnings: SourceWarning[];
}

/**
 * Reads the logo of a placement: an SVG, PNG or JPEG file, or its bytes or SVG text. A file is
 * referred to by its absolute path, anything else is embedded.
 */
export async function loadLogo(source: string | Uint8Array): Promise<PlacedLogo> {
  const loaded = await loadSource(source);
  if (loaded.color) throw new Error("a placement needs an SVG, PNG or JPEG image, not a color");
  const isPath = typeof source === "string" && !source.trimStart().startsWith("<");
  const bytes = typeof source === "string" ? Buffer.from(source) : source;
  // The wrapper draws a raster as it is stored: resvg ignores EXIF orientation.
  const { width, height } = loaded.svg ?? (await sharp(loaded.image).metadata());
  const mime = loaded.svg ? "image/svg+xml" : `image/${sniffFormat(bytes)}`;
  const href = isPath
    ? resolve(source)
    : `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
  return { href, width: width!, height: height!, warnings: loaded.warnings };
}

/** The SVG source that draws `logo` as `placement` says in a content of `width` x `height`. */
export function loadPlaced(
  logo: PlacedLogo,
  placement: Placement,
  width: number,
  height: number,
): LoadedSource {
  const placed = loadSvg(placementSvg(placement, logo, width, height), process.cwd());
  return { ...placed, warnings: [...logo.warnings, ...placed.warnings] };
}

/** Draws a loaded source at `width` by `height`. */
export async function rasterizeSource(
  { color, image, svg }: LoadedSource,
  width: number,
  height: number,
  fit: Fit,
): Promise<Raster> {
  if (color) return solid(color, width, height);
  const drawn = svg && drawSvg(svg, width, height, fit);
  const { data, info } = await sharp(drawn ? drawn.pixels : image, drawn && { raw: drawn.raw })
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
  return {
    width: info.width,
    height: info.height,
    data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength),
  };
}

function solid(hex: string, width: number, height: number): Raster {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set([r!, g!, b!, 255], i);
  return { width, height, data };
}

// System fonts are off: the result must not depend on the machine.
const font = { loadSystemFonts: false };

function loadSvg(source: string, baseDir: string): LoadedSource {
  const { text, missing } = anchorImages(source, baseDir);
  const { width, height } = new Resvg(text, { font });
  const warnings: SourceWarning[] = /<text[\s>]/.test(text)
    ? [{ level: "unsupported", feature: "SVG text", detail: "convert it to paths" }]
    : [];
  for (const href of missing) {
    warnings.push({ level: "unsupported", feature: "SVG image not found", detail: href });
  }
  return { svg: { text, width, height }, warnings };
}

/**
 * Rasterizes an SVG at the scale the fit needs, so that it is drawn sharp and not enlarged
 * afterwards.
 */
function drawSvg(svg: NonNullable<LoadedSource["svg"]>, width: number, height: number, fit: Fit) {
  const scale = {
    contain: Math.min(width / svg.width, height / svg.height),
    cover: Math.max(width / svg.width, height / svg.height),
    stretch: width / svg.width,
  }[fit];
  const target = Math.max(1, Math.round(svg.width * scale));
  const image = new Resvg(svg.text, { font, fitTo: { mode: "width", value: target } }).render();
  return {
    pixels: unpremultiply(image.pixels),
    raw: { width: image.width, height: image.height, channels: 4 } as CreateRaw,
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
  const paths = new Map<string, string>();
  const anchored = text.replace(IMAGE_HREF, (whole, head: string, quote: string, href: string) => {
    if (/^(data|https?|file):/i.test(href)) return whole;
    // The attribute holds XML text: the file name is the decoded value.
    const decoded = href
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&");
    const path = resolve(baseDir, decoded);
    paths.set(href, path);
    const escaped = path
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
    return `${head}${quote}${escaped}${quote}`;
  });
  const missing = [...paths].filter(([, path]) => !existsSync(path)).map(([href]) => href);
  return { text: anchored, missing };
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
