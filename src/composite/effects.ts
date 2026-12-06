import { patternOverlayData, patternTile } from "../psd/pixels.ts";
import type { Layer, PsdDocument } from "../psd/model.ts";
import { blendFunction } from "./blend.ts";

/** Layer effects the compositor draws, by ag-psd key. */
export const RENDERED_EFFECTS = new Set(["patternOverlay", "bevel"]);

/** Recolors `row[xa..xb)` (straight RGBA floats) of document row `y` where the layer has pixels. */
export type RowEffect = (y: number, row: Float32Array, xa: number, xb: number) => void;

/**
 * The pattern overlay effect: the layer's own color is blended with the tiled pattern, inside
 * the layer's shape. The tile origin is the layer's top-left corner when the effect is aligned
 * with the layer, the document's otherwise, then moved by the phase. Scale and angle are not
 * applied (the reader warns). `undefined` when there is no usable overlay.
 */
export function patternOverlayOf(doc: PsdDocument, layer: Layer): RowEffect | undefined {
  const overlay = patternOverlayData(layer);
  const tile = overlay?.pattern && patternTile(doc, overlay.pattern.id);
  if (!overlay || !tile || !layer.bounds) return undefined;
  const { w, h } = tile.bounds;
  const originX = (overlay.align === false ? 0 : layer.bounds.left) + (overlay.phase?.x ?? 0);
  const originY = (overlay.align === false ? 0 : layer.bounds.top) + (overlay.phase?.y ?? 0);
  const opacity = overlay.opacity ?? 1;
  const fn = blendFunction(overlay.blendMode ?? "normal");
  const b = new Float32Array(3);
  const s = new Float32Array(3);
  const m = new Float32Array(3);
  return (y, row, xa, xb) => {
    const ty = (((y - originY) % h) + h) % h;
    for (let x = xa; x < xb; x++) {
      const o = x * 4;
      if (row[o + 3]! <= 0) continue;
      const tx = (((x - originX) % w) + w) % w;
      const p = (ty * w + tx) * 4;
      const alpha = opacity * (tile.data[p + 3]! / 255);
      for (let c = 0; c < 3; c++) {
        b[c] = row[o + c]!;
        s[c] = tile.data[p + c]! / 255;
      }
      if (fn) fn(b, s, m);
      else m.set(s);
      for (let c = 0; c < 3; c++) row[o + c] = b[c]! + (m[c]! - b[c]!) * alpha;
    }
  };
}
