import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePsdUint8Array } from "ag-psd";
import type { Layer, LinkedFile, WarpStyle } from "ag-psd";
import "../../src/psd/ag-runtime.ts";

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
  options: { sourceId: string; hidden?: boolean; x?: number; warpStyle?: WarpStyle },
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
      warp: { style: options.warpStyle ?? "none" },
    },
  };
}

export function linkedFile(id: string, name: string): LinkedFile {
  return { id, name, type: "png", data: new Uint8Array([0]) };
}

/** Writes a PSD to a fresh temporary directory and returns its path. */
export async function writeFixture(
  layers: Layer[],
  linkedFiles: LinkedFile[] = [],
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "calque-"));
  const path = join(dir, "fixture.psd");
  const bytes = writePsdUint8Array({
    width: SIZE,
    height: SIZE,
    children: layers,
    linkedFiles,
    imageData: pixels(SIZE, SIZE, [255, 255, 255, 255]),
  });
  await writeFile(path, bytes);
  return path;
}
