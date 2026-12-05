export interface Vertex {
  x: number;
  y: number;
  u: number;
  v: number;
}

/**
 * Called for each pixel that the triangle covers. `covered` of the `n * n` sub-samples of the
 * pixel are inside. `u` and `v` are the texture coordinates at the pixel center, extrapolated
 * when the center itself is outside the triangle.
 */
export type PixelVisitor = (px: number, py: number, covered: number, u: number, v: number) => void;

/**
 * Rasterizes a triangle with affine texture mapping. Each pixel holds `n` by `n` coverage
 * sub-samples on a regular grid. A sample on an edge shared by two triangles belongs to exactly
 * one of them (the edge direction decides), so a mesh has neither gaps nor double hits.
 * Pixels outside `[0, width) x [0, height)` are not visited.
 */
export function rasterizeTriangle(
  a: Vertex,
  b: Vertex,
  c: Vertex,
  width: number,
  height: number,
  n: number,
  visit: PixelVisitor,
): void {
  const area = edge(a, b, c.x, c.y);
  if (area === 0 || !Number.isFinite(area)) return;
  // Keep a positive orientation: the inside test below depends on it.
  if (area < 0) [b, c] = [c, b];
  const x0 = Math.max(0, Math.floor(Math.min(a.x, b.x, c.x)));
  const x1 = Math.min(width - 1, Math.floor(Math.max(a.x, b.x, c.x)));
  const y0 = Math.max(0, Math.floor(Math.min(a.y, b.y, c.y)));
  const y1 = Math.min(height - 1, Math.floor(Math.max(a.y, b.y, c.y)));
  const bias0 = isOwnEdge(b, c);
  const bias1 = isOwnEdge(c, a);
  const bias2 = isOwnEdge(a, b);
  // Texture coordinates are affine in x and y: u = u0 + dudx * x + dudy * y.
  const { dudx, dudy, dvdx, dvdy } = textureGradient(a, b, c)!;
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      let covered = 0;
      for (let j = 0; j < n; j++) {
        const sy = py + (j + 0.5) / n;
        for (let i = 0; i < n; i++) {
          const sx = px + (i + 0.5) / n;
          if (
            inside(edge(b, c, sx, sy), bias0) &&
            inside(edge(c, a, sx, sy), bias1) &&
            inside(edge(a, b, sx, sy), bias2)
          ) {
            covered++;
          }
        }
      }
      if (covered === 0) continue;
      const dx = px + 0.5 - a.x;
      const dy = py + 0.5 - a.y;
      visit(px, py, covered, a.u + dudx * dx + dudy * dy, a.v + dvdx * dx + dvdy * dy);
    }
  }
}

/** Texture derivatives per screen pixel of the affine map of a triangle; `undefined` if flat. */
export function textureGradient(
  a: Vertex,
  b: Vertex,
  c: Vertex,
): { dudx: number; dudy: number; dvdx: number; dvdy: number } | undefined {
  const det = edge(a, b, c.x, c.y);
  if (det === 0) return undefined;
  return {
    dudx: ((b.u - a.u) * (c.y - a.y) - (c.u - a.u) * (b.y - a.y)) / det,
    dudy: ((c.u - a.u) * (b.x - a.x) - (b.u - a.u) * (c.x - a.x)) / det,
    dvdx: ((b.v - a.v) * (c.y - a.y) - (c.v - a.v) * (b.y - a.y)) / det,
    dvdy: ((c.v - a.v) * (b.x - a.x) - (b.v - a.v) * (c.x - a.x)) / det,
  };
}

function edge(p: Vertex, q: Vertex, x: number, y: number): number {
  return (q.x - p.x) * (y - p.y) - (q.y - p.y) * (x - p.x);
}

function inside(w: number, ownsEdge: boolean): boolean {
  return w > 0 || (w === 0 && ownsEdge);
}

/** Of the two triangles that share an edge, exactly one walks it in this direction. */
function isOwnEdge(p: Vertex, q: Vertex): boolean {
  const dy = q.y - p.y;
  return dy > 0 || (dy === 0 && q.x - p.x < 0);
}
