/**
 * Exact Euclidean distances to the edge of a shape: a pixel is inside where `alpha >= 0.5`.
 * `inside` holds, for each inside pixel, the distance between its center and the nearest outside
 * pixel's center, 0 elsewhere. `outside` is the same from the other side. A side with no pixel
 * leaves the other at a huge value.
 */
export function edgeDistances(
  alpha: ArrayLike<number>,
  width: number,
  height: number,
): { inside: Float32Array; outside: Float32Array } {
  const isInside = new Uint8Array(width * height);
  for (let i = 0; i < isInside.length; i++) isInside[i] = alpha[i]! >= 0.5 ? 1 : 0;
  return {
    inside: distanceTo(isInside, 0, width, height),
    outside: distanceTo(isInside, 1, width, height),
  };
}

/** Stands for "no pixel of the set on this line yet": large, but finite so that sums stay ordered. */
const FAR = 1e20;

/**
 * Distance from each pixel to the nearest pixel where `set[i] === value`. A squared distance
 * transform along the columns, then along the rows, each pass taking the lower envelope of
 * parabolas rooted at the pixels: the result is exact, not a chamfer estimate.
 */
function distanceTo(set: Uint8Array, value: number, width: number, height: number): Float32Array {
  const grid = new Float64Array(width * height);
  for (let i = 0; i < grid.length; i++) grid[i] = set[i] === value ? 0 : FAR;
  const n = Math.max(width, height);
  const f = new Float64Array(n);
  const d = new Float64Array(n);
  const v = new Int32Array(n);
  const z = new Float64Array(n + 1);
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) f[y] = grid[y * width + x]!;
    envelope(f, d, v, z, height);
    for (let y = 0; y < height; y++) grid[y * width + x] = d[y]!;
  }
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) f[x] = grid[row + x]!;
    envelope(f, d, v, z, width);
    for (let x = 0; x < width; x++) out[row + x] = Math.sqrt(d[x]!);
  }
  return out;
}

/**
 * One line of the squared distance transform: `d[q] = min over p of (q - p)^2 + f[p]`. `v` lists
 * the parabolas of the lower envelope and `z` the abscissas where each one takes over.
 */
function envelope(
  f: Float64Array,
  d: Float64Array,
  v: Int32Array,
  z: Float64Array,
  n: number,
): void {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    const meet = (p: number) => (f[q]! + q * q - (f[p]! + p * p)) / (2 * (q - p));
    let s = meet(v[k]!);
    // z[0] is -Infinity: k never goes below 0.
    while (s <= z[k]!) s = meet(v[--k]!);
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++;
    const p = v[k]!;
    d[q] = (q - p) * (q - p) + f[p]!;
  }
}
