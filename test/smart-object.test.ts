import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import sharp from "sharp";
import { renderDocument } from "../src/composite/compose.ts";
import { Document } from "../src/document.ts";
import { readPsdFile } from "../src/psd/read.ts";
import type { Raster } from "../src/raster/buffer.ts";
import { buildPyramid } from "../src/raster/sample.ts";
import { homography, project, rectCorners } from "../src/smart-object/homography.ts";
import { hullOf, identityGrid, isIdentity, tessellate } from "../src/smart-object/mesh.ts";
import type { MeshGrid } from "../src/smart-object/mesh.ts";
import { warpToDocument } from "../src/smart-object/render.ts";
import {
  guid,
  linkedFile,
  pixelLayer,
  smartObjectLayer,
  writeFixture,
} from "./fixtures/synthetic.ts";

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

test("a regular grid in any hull is the identity, a moved control point is not", () => {
  const points: MeshGrid["points"] = [];
  for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) points.push([100 + i * 20, 50 + j * 10]);
  const grid: MeshGrid = { cols: 4, rows: 4, points };
  assert.equal(isIdentity(grid, hullOf(grid)), true);
  const moved: MeshGrid = {
    ...grid,
    points: points.map(([x, y], k) => (k === 5 ? [x + 5, y] : [x, y])),
  };
  assert.equal(isIdentity(moved, hullOf(moved)), false);
});

test("a smart object is drawn from its embedded PNG, not from its stored pixels", async () => {
  const png = await sharp({
    create: { width: 4, height: 4, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
  })
    .png()
    .toBuffer();
  const path = await writeFixture(
    [smartObjectLayer("Logo", { sourceId: guid(1) })],
    [{ ...linkedFile(guid(1), "a.png"), data: new Uint8Array(png) }],
  );
  const doc = await readPsdFile(path);
  const { data, width } = renderDocument(doc);
  assert.deepEqual(
    [...data.subarray((8 * width + 8) * 4, (8 * width + 8) * 4 + 4)],
    [255, 0, 0, 255],
  );
  assert.deepEqual(
    doc.warnings.filter((w) => w.code === "smart-object"),
    [],
  );
});

test("a PNG inside an embedded PSD is decoded, and the PSD's warnings reach the parent", async () => {
  const png = await sharp({
    create: { width: 4, height: 4, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
  })
    .png()
    .toBuffer();
  const inner = await writeFixture(
    [
      { ...pixelLayer("Dissolved"), blendMode: "dissolve" },
      smartObjectLayer("Inner", { sourceId: guid(1) }),
    ],
    [{ ...linkedFile(guid(1), "a.png"), data: new Uint8Array(png) }],
  );
  const path = await writeFixture(
    [smartObjectLayer("Outer", { sourceId: guid(2) })],
    [{ ...linkedFile(guid(2), "inner.psd"), type: "psd", data: await readFile(inner) }],
  );
  const doc = await readPsdFile(path);
  const { data, width } = renderDocument(doc);
  // The inner PNG covers the top-left quarter of the inner document, so 4 pixels of the outer one.
  const [r, g, b] = data.subarray((1 * width + 1) * 4, (1 * width + 1) * 4 + 3);
  assert.ok(r! > 230 && g! < 25 && b! < 25, `expected red, got ${[r, g, b]}`);
  assert.ok(doc.warnings.some((w) => w.code === "embedded" && w.message.includes("Outer")));
});

test("the warnings of an embedded PSD stay silent when every layer keeps its stored pixels", async () => {
  const png = await sharp({
    create: { width: 4, height: 4, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
  })
    .png()
    .toBuffer();
  const inner = await writeFixture(
    [
      { ...pixelLayer("Dissolved"), blendMode: "dissolve" },
      smartObjectLayer("Inner", { sourceId: guid(1) }),
    ],
    [{ ...linkedFile(guid(1), "a.png"), data: new Uint8Array(png) }],
  );
  const embedded = [{ ...linkedFile(guid(2), "inner.psd"), type: "psd" as const }];
  embedded[0]!.data = await readFile(inner);
  const path = await writeFixture(
    [smartObjectLayer("Outer", { sourceId: guid(2), warpStyle: "wave" })],
    embedded,
  );
  const doc = await readPsdFile(path);
  assert.deepEqual(
    doc.warnings.map(({ code, level }) => ({ code, level })),
    [{ code: "warp", level: "stored" }],
  );
});

test("unreadable content falls back to the stored pixels with a warning", async () => {
  const path = await writeFixture(
    [smartObjectLayer("Logo", { sourceId: guid(1) })],
    [linkedFile(guid(1), "a.png")],
  );
  const doc = await readPsdFile(path);
  const { data, width } = renderDocument(doc);
  assert.deepEqual(
    [...data.subarray((8 * width + 8) * 4, (8 * width + 8) * 4 + 4)],
    [10, 20, 30, 255],
  );
  const warnings = doc.warnings.filter((w) => w.code === "smart-object");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]!.level, "stored");
});

const CYLINDER = [2, 38, 38, 2, 0.05, 0.1, 0.5];

async function cylinderFixture(values?: number[]): Promise<string> {
  const png = await sharp({
    create: { width: 40, height: 40, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
  })
    .png()
    .toBuffer();
  return writeFixture(
    [
      smartObjectLayer("Cup", { sourceId: guid(1), warpStyle: "cylinder", warpValues: values }),
      smartObjectLayer("Cup", { sourceId: guid(1), warpStyle: "cylinder", warpValues: values }),
    ],
    [{ ...linkedFile(guid(1), "a.png"), data: new Uint8Array(png) }],
  );
}

test("a cylinder is drawn from its content, with an approximate warning", async () => {
  const doc = await readPsdFile(await cylinderFixture(CYLINDER));
  const { data, width } = renderDocument(doc);
  assert.deepEqual(
    [...data.subarray((8 * width + 8) * 4, (8 * width + 8) * 4 + 4)],
    [255, 0, 0, 255],
  );
  const warnings = doc.warnings.filter((w) => w.code === "warp");
  assert.deepEqual(
    warnings.map(({ level, feature }) => ({ level, feature })),
    [
      { level: "approximate", feature: "cylinder warp" },
      { level: "approximate", feature: "cylinder warp" },
    ],
  );
});

test("replacing a cylinder lists the layers of its source", async () => {
  const doc = await Document.open(await cylinderFixture(CYLINDER));
  const result = await doc.replaceSmartObject("Cup#1", "#00ff00");
  assert.deepEqual(result.affectedLayers.map((l) => l.selector).toSorted(), ["Cup#1", "Cup#2"]);
});

test("a cylinder without seven values keeps its stored pixels", async () => {
  const doc = await readPsdFile(await cylinderFixture([2, 38, 38]));
  const { data, width } = renderDocument(doc);
  assert.deepEqual(
    [...data.subarray((8 * width + 8) * 4, (8 * width + 8) * 4 + 4)],
    [10, 20, 30, 255],
  );
  assert.deepEqual(
    doc.warnings.filter((w) => w.code === "warp").map(({ level }) => level),
    ["stored", "stored"],
  );
});
