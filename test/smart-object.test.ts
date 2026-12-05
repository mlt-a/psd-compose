import assert from "node:assert/strict";
import { test } from "node:test";
import type { Raster } from "../src/raster/buffer.ts";
import { buildPyramid } from "../src/raster/sample.ts";
import { homography, project, rectCorners } from "../src/smart-object/homography.ts";
import { identityGrid, tessellate } from "../src/smart-object/mesh.ts";
import type { MeshGrid } from "../src/smart-object/mesh.ts";
import { warpToDocument } from "../src/smart-object/render.ts";

function raster(width: number, height: number, color: (x: number, y: number) => number[]): Raster {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(color(x, y), (y * width + x) * 4);
  }
  return { width, height, data };
}

const canvas = { width: 64, height: 64 };

test("an identity mesh in an unscaled rectangle copies the content pixel for pixel", () => {
  const source = raster(8, 6, (x, y) => [x * 30, y * 40, (x * 7 + y * 13) % 256, 255]);
  const quad = rectCorners(3, 2, 11, 8);
  const { bounds, image } = warpToDocument(
    buildPyramid(source),
    8,
    6,
    identityGrid(),
    quad,
    canvas,
  );
  assert.deepEqual(bounds, { left: 3, top: 2, right: 11, bottom: 8 });
  assert.deepEqual([...image.data], [...source.data]);
});

test("a homography sends the four corners to the four quad corners, in order", () => {
  const quad = [
    [10, 20],
    [90, 5],
    [100, 70],
    [0, 60],
  ] as const;
  const h = homography(rectCorners(0, 0, 50, 40), quad);
  const corners = rectCorners(0, 0, 50, 40).map(([x, y]) => project(h, x, y)!);
  corners.forEach(([x, y], i) => {
    assert.ok(Math.abs(x - quad[i]![0]) < 1e-6 && Math.abs(y - quad[i]![1]) < 1e-6, `corner ${i}`);
  });
});

test("a 4x reduction of a one-pixel checkerboard is flat gray, not moire", () => {
  const checker = raster(64, 64, (x, y) =>
    ((x + y) & 1) === 0 ? [255, 255, 255, 255] : [0, 0, 0, 255],
  );
  const { image } = warpToDocument(
    buildPyramid(checker),
    64,
    64,
    identityGrid(),
    rectCorners(0, 0, 16, 16),
    canvas,
  );
  for (let y = 1; y < 15; y++) {
    for (let x = 1; x < 15; x++) {
      const v = image.data[(y * image.width + x) * 4]!;
      assert.ok(Math.abs(v - 127.5) <= 12, `pixel ${x},${y} is ${v}`);
    }
  }
});

test("the corners of a Bezier patch are its corner control points", () => {
  const points: MeshGrid["points"] = [];
  for (let j = 0; j < 7; j++) for (let i = 0; i < 7; i++) points.push([i * 10 + j, j * 10 - i]);
  const grid: MeshGrid = { cols: 7, rows: 7, points };
  const { width, height, xy } = tessellate(grid, 4);
  const at = (i: number, j: number) => [xy[(j * width + i) * 2], xy[(j * width + i) * 2 + 1]];
  assert.equal(width, 9);
  assert.equal(height, 9);
  assert.deepEqual(at(0, 0), points[0]);
  assert.deepEqual(at(8, 0), points[6]);
  assert.deepEqual(at(0, 8), points[42]);
  assert.deepEqual(at(8, 8), points[48]);
  // The seam between two patches is a shared control point.
  assert.deepEqual(at(4, 4), points[3 * 7 + 3]);
});
