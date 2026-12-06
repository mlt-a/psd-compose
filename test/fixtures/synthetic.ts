import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePsdUint8Array } from "ag-psd";
import type { BlendMode, Layer, LinkedFile, PixelData, WarpStyle } from "ag-psd";
import "../../src/psd/ag-runtime.ts";
import { parsePsd } from "../../src/psd/read.ts";
import type { PsdDocument } from "../../src/psd/model.ts";
import type { Raster } from "../../src/raster/buffer.ts";

const SIZE = 64;
let placedCount = 1000;

/** ag-psd only writes placed layer ids in GUID format. */
export function guid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function pixels(width: number, height: number, rgba: [number, number, number, number]) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
  return { width, height, data };
}

export function pixelLayer(name: string, options: { hidden?: boolean } = {}): Layer {
  return {
    name,
    top: 0,
    left: 0,
    bottom: SIZE,
    right: SIZE,
    hidden: options.hidden ?? false,
    imageData: pixels(SIZE, SIZE, [200, 100, 50, 255]),
  };
}

export function smartObjectLayer(
  name: string,
  options: {
    sourceId: string;
    hidden?: boolean;
    x?: number;
    warpStyle?: WarpStyle;
    warpValues?: number[];
  },
): Layer {
  const x = options.x ?? 0;
  return {
    ...pixelLayer(name, options),
    left: x,
    right: x + 16,
    bottom: 16,
    imageData: pixels(16, 16, [10, 20, 30, 255]),
    placedLayer: {
      id: options.sourceId,
      placed: guid(++placedCount),
      type: "raster",
      transform: [x, 0, x + 16, 0, x + 16, 16, x, 16],
      width: 100,
      height: 50,
      warp: { style: options.warpStyle ?? "none", values: options.warpValues },
    },
  };
}

/** The RGBA values at `x`, `y`. */
export function pixel({ data, width }: Raster, x: number, y: number): number[] {
  const i = (y * width + x) * 4;
  return [...data.subarray(i, i + 4)];
}

export function linkedFile(id: string, name: string): LinkedFile {
  return { id, name, type: "png", data: new Uint8Array([0]) };
}

/** Writes a PSD to a fresh temporary directory and returns its path. */
export async function writeFixture(
  layers: Layer[],
  linkedFiles: LinkedFile[] = [],
  size = SIZE,
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "psd-compose-"));
  const path = join(dir, "fixture.psd");
  const bytes = writePsdUint8Array({
    width: size,
    height: size,
    children: layers,
    linkedFiles,
    imageData: pixels(size, size, [255, 255, 255, 255]),
  });
  await writeFile(path, bytes);
  return path;
}

type Rgba = [number, number, number, number];

export interface SolidOptions {
  /** `[left, top, right, bottom]`. Defaults to the whole document. */
  rect?: [number, number, number, number];
  blendMode?: BlendMode;
  opacity?: number;
  fillOpacity?: number;
  clipping?: boolean;
  blendClippedElements?: boolean;
  /** A mask of one value over `rect`, with the value used outside it. */
  mask?: {
    rect: [number, number, number, number];
    value: number;
    defaultColor: number;
    density?: number;
    feather?: number;
  };
}

/** A pixel layer of one color. `size` is the document size, used for the default rect. */
export function solidLayer(
  name: string,
  rgba: Rgba,
  options: SolidOptions = {},
  size = SIZE,
): Layer {
  const [left, top, right, bottom] = options.rect ?? [0, 0, size, size];
  const { mask } = options;
  return {
    name,
    left,
    top,
    right,
    bottom,
    blendMode: options.blendMode ?? "normal",
    opacity: options.opacity ?? 1,
    fillOpacity: options.fillOpacity ?? 1,
    clipping: options.clipping ?? false,
    ...(options.blendClippedElements !== undefined && {
      blendClippendElements: options.blendClippedElements,
    }),
    imageData: pixels(right - left, bottom - top, rgba),
    ...(mask && {
      mask: {
        left: mask.rect[0],
        top: mask.rect[1],
        right: mask.rect[2],
        bottom: mask.rect[3],
        defaultColor: mask.defaultColor,
        ...(mask.density !== undefined && { userMaskDensity: mask.density }),
        ...(mask.feather !== undefined && { userMaskFeather: mask.feather }),
        imageData: pixels(mask.rect[2] - mask.rect[0], mask.rect[3] - mask.rect[1], [
          mask.value,
          mask.value,
          mask.value,
          255,
        ]),
      },
    }),
  };
}

/** A raster where `color(x, y)` gives the RGBA of each pixel. */
export function rasterFrom(
  width: number,
  height: number,
  color: (x: number, y: number) => Rgba,
): Raster {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(color(x, y), (y * width + x) * 4);
  }
  return { width, height, data };
}

/** A luminance step: gray 100 left of column `at`, gray 200 from it on. */
export function grayStep(at: number): (x: number) => Rgba {
  return (x) => (x < at ? [100, 100, 100, 255] : [200, 200, 200, 255]);
}

/** An opaque layer over `rect` (the whole document by default), `grayStep(at)` in document columns. */
export function stepLayer(
  name: string,
  at: number,
  options: { hidden?: boolean; rect?: [number, number, number, number] } = {},
): Layer {
  const [left, top, right, bottom] = options.rect ?? [0, 0, SIZE, SIZE];
  const step = grayStep(at);
  return {
    name,
    left,
    top,
    right,
    bottom,
    hidden: options.hidden ?? false,
    imageData: rasterFrom(right - left, bottom - top, (x) => step(left + x)),
  };
}

/** An opaque pixel layer whose color varies with the position: its mean is no pixel's color. */
export function texturedLayer(name: string, size = SIZE): Layer {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      data.set([150 + x, 170 + y, 190 + ((x * y) % 50), 255], (y * size + x) * 4);
    }
  }
  return {
    name,
    left: 0,
    top: 0,
    right: size,
    bottom: size,
    imageData: { width: size, height: size, data },
  };
}

/**
 * A solid color fill layer. Its stored pixels are `stored` (default: the fill color), to tell
 * them from a render that draws the color.
 */
export function fillLayer(
  name: string,
  color: [number, number, number],
  options: SolidOptions & { stored?: Rgba } = {},
  size = SIZE,
): Layer {
  const [r, g, b] = color;
  return {
    ...solidLayer(name, options.stored ?? [r, g, b, 255], options, size),
    vectorFill: { type: "color", color: { r, g, b } },
  };
}

/** Writes and re-reads a PSD in memory, with pixels. `preview` is the stored flattened image. */
export function fixtureDocument(
  layers: Layer[],
  size = SIZE,
  preview: PixelData = pixels(size, size, [255, 255, 255, 255]),
): PsdDocument {
  const bytes = writePsdUint8Array({
    width: size,
    height: size,
    children: layers,
    imageData: preview,
  });
  return parsePsd(bytes);
}
