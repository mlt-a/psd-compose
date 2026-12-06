import type { Quad } from "../psd/model.ts";

/** Row-major 3x3 matrix with `h[8] = 1`. */
export type Homography = readonly number[];

export type Point = readonly [x: number, y: number];

/** The projective map that sends the four `from` points to the four `to` points, in order. */
export function homography(from: readonly Point[], to: readonly Point[]): Homography {
  // Unknowns h0..h7: X = (h0 x + h1 y + h2) / (h6 x + h7 y + 1), Y = (h3 x + h4 y + h5) / (…).
  const m: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = from[i]!;
    const [X, Y] = to[i]!;
    m.push([x, y, 1, 0, 0, 0, -x * X, -y * X, X]);
    m.push([0, 0, 0, x, y, 1, -x * Y, -y * Y, Y]);
  }
  return [...solve(m), 1];
}

/** Gauss-Jordan elimination with partial pivoting on an augmented 8x9 system. */
function solve(m: number[][]): number[] {
  const n = m.length;
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(m[r]![col]!) > Math.abs(m[pivot]![col]!)) pivot = r;
    }
    [m[col], m[pivot]] = [m[pivot]!, m[col]!];
    const diagonal = m[col]![col]!;
    if (Math.abs(diagonal) < 1e-12) throw new Error("degenerate quad: the corners are collinear");
    for (let k = col; k <= n; k++) m[col]![k] = m[col]![k]! / diagonal;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = m[r]![col]!;
      for (let k = col; k <= n; k++) m[r]![k] = m[r]![k]! - factor * m[col]![k]!;
    }
  }
  return m.map((row) => row[n]!);
}

/** Maps a point. `undefined` when it lies on or behind the horizon (non-positive denominator). */
export function project(h: Homography, x: number, y: number): [number, number] | undefined {
  const w = h[6]! * x + h[7]! * y + 1;
  if (!(w > 1e-9)) return undefined;
  return [(h[0]! * x + h[1]! * y + h[2]!) / w, (h[3]! * x + h[4]! * y + h[5]!) / w];
}

/** The corners of an axis-aligned rectangle: top-left, top-right, bottom-right, bottom-left. */
export function rectCorners(left: number, top: number, right: number, bottom: number): Quad {
  return [
    [left, top],
    [right, top],
    [right, bottom],
    [left, bottom],
  ];
}

/** The lengths of the sides of a quad: top, right, bottom, left. */
export function sides([a, b, c, d]: Quad): [number, number, number, number] {
  const length = (p: Quad[number], q: Quad[number]) => Math.hypot(q[0] - p[0], q[1] - p[1]);
  return [length(a, b), length(b, c), length(c, d), length(d, a)];
}

/** The mean length of the sides of a quad. */
export function meanSide(quad: Quad): number {
  return sides(quad).reduce((sum, side) => sum + side, 0) / 4;
}
