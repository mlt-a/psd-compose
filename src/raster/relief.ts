import { blurPlanes } from "./blur.ts";

export interface ReliefOptions {
  /** Pixels over which the heights rise by 1: it scales the slopes with `depth`. */
  size: number;
  /** Percent. At 100, a rise of 1 over `size` pixels is a 45 degree slope. */
  depth: number;
  /** Direction the light comes from, in degrees counterclockwise from the right, y down. */
  angle: number;
  /** Height of the light above the surface, in degrees. */
  altitude: number;
  /** Deviation in pixels of a Gaussian blur of both planes, 0 for none. */
  soften: number;
}

/**
 * Lambert shading of a height field (`width * height` values, row after row) lit from one
 * direction. A flat surface gets neither plane: `highlight` (0..1) is how much more a pixel faces
 * the light than flat ground, `shadow` (0..1) how much less.
 */
export function reliefShading(
  heights: Float32Array,
  width: number,
  height: number,
  { size, depth, angle, altitude, soften }: ReliefOptions,
): { highlight: Float32Array; shadow: Float32Array } {
  const k = (size * depth) / 100;
  const theta = (angle * Math.PI) / 180;
  const alpha = (altitude * Math.PI) / 180;
  const lx = Math.cos(alpha) * Math.cos(theta);
  const ly = -Math.cos(alpha) * Math.sin(theta);
  const lz = Math.sin(alpha);
  // Flat ground faces the light by `lz`. Grazing (0) or overhead (90) light leaves one plane no range.
  const above = Math.max(1 - lz, 1e-6);
  const below = Math.max(lz, 1e-6);
  const highlight = new Float32Array(width * height);
  const shadow = new Float32Array(width * height);
  const at = (x: number, y: number) =>
    heights[Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))]!;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const nx = (-(at(x + 1, y) - at(x - 1, y)) / 2) * k;
      const ny = (-(at(x, y + 1) - at(x, y - 1)) / 2) * k;
      const s = (nx * lx + ny * ly + lz) / Math.sqrt(nx * nx + ny * ny + 1);
      const i = y * width + x;
      highlight[i] = Math.max(0, s - lz) / above;
      shadow[i] = Math.min(1, Math.max(0, (lz - s) / below));
    }
  }
  blurPlanes([highlight, shadow], width, height, soften);
  return { highlight, shadow };
}
