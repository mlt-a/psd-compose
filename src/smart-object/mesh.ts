import type { Warp } from "ag-psd";
import type { Point } from "./homography.ts";

/** A grid of control points in row-major order: `cols` points per row, `rows` rows. */
export interface MeshGrid {
  cols: number;
  rows: number;
  points: Point[];
}

/** The grid is `(3n + 1)` by `(3m + 1)` points: `n` by `m` bicubic Bezier patches sharing edges. */
const isPatchCount = (n: number) => n >= 4 && (n - 1) % 3 === 0;

/** The unit square as a single patch: a mesh that does not deform. */
export function identityGrid(): MeshGrid {
  const points: Point[] = [];
  for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) points.push([i / 3, j / 3]);
  return { cols: 4, rows: 4, points };
}

/**
 * The control points of a custom warp, in the content space of the smart object (absolute
 * coordinates, in the same frame as the warp bounds). `undefined` when the warp has no usable
 * mesh.
 */
export function meshGridOf(warp: Warp | undefined): MeshGrid | undefined {
  const mesh = warp?.customEnvelopeWarp?.meshPoints;
  const cols = warp?.uOrder ?? 0;
  const rows = warp?.vOrder ?? 0;
  if (!mesh || mesh.length !== cols * rows || !isPatchCount(cols) || !isPatchCount(rows)) {
    return undefined;
  }
  return { cols, rows, points: mesh.map((p): Point => [p.x, p.y]) };
}

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Bounding box of the control points. Photoshop maps it onto the placement quad. */
export function hullOf(grid: MeshGrid): Rect {
  const xs = grid.points.map((p) => p[0]);
  const ys = grid.points.map((p) => p[1]);
  return {
    left: Math.min(...xs),
    top: Math.min(...ys),
    right: Math.max(...xs),
    bottom: Math.max(...ys),
  };
}

/**
 * Whether the points are the regular grid of `hull`: a custom warp that deforms nothing. Such
 * meshes sit on the grid to float precision, deformed ones are off by tens of units.
 */
export function isIdentity(grid: MeshGrid, hull: Rect): boolean {
  return grid.points.every(([x, y], k) => {
    const i = k % grid.cols;
    const j = Math.floor(k / grid.cols);
    const gx = hull.left + ((hull.right - hull.left) * i) / (grid.cols - 1);
    const gy = hull.top + ((hull.bottom - hull.top) * j) / (grid.rows - 1);
    return Math.abs(x - gx) <= 1e-6 && Math.abs(y - gy) <= 1e-6;
  });
}

/** The four cubic Bezier weights at `t`. */
export function weights(t: number, out: number[] | Float64Array): void {
  const s = 1 - t;
  out[0] = s * s * s;
  out[1] = 3 * t * s * s;
  out[2] = 3 * t * t * s;
  out[3] = t * t * t;
}

/**
 * Samples the surface on a regular lattice of `divisions` steps per patch. Returns the points
 * of the lattice, row by row, `(patchesX * divisions + 1)` per row. The lattice position
 * `(i, j)` is the source image position `i / (patchesX * divisions)` across and `j / …` down.
 */
export function tessellate(
  grid: MeshGrid,
  divisions: number,
): { width: number; height: number; xy: Float64Array } {
  const patchesX = (grid.cols - 1) / 3;
  const patchesY = (grid.rows - 1) / 3;
  const width = patchesX * divisions + 1;
  const height = patchesY * divisions + 1;
  const xy = new Float64Array(width * height * 2);
  const wu = [0, 0, 0, 0];
  const wv = [0, 0, 0, 0];
  for (let j = 0; j < height; j++) {
    // The last lattice line belongs to the last patch, at t = 1.
    const pj = Math.min(Math.floor(j / divisions), patchesY - 1);
    weights((j - pj * divisions) / divisions, wv);
    for (let i = 0; i < width; i++) {
      const pi = Math.min(Math.floor(i / divisions), patchesX - 1);
      weights((i - pi * divisions) / divisions, wu);
      let x = 0;
      let y = 0;
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          const p = grid.points[(3 * pj + r) * grid.cols + 3 * pi + c]!;
          const weight = wv[r]! * wu[c]!;
          x += p[0] * weight;
          y += p[1] * weight;
        }
      }
      const o = (j * width + i) * 2;
      xy[o] = x;
      xy[o + 1] = y;
    }
  }
  return { width, height, xy };
}
