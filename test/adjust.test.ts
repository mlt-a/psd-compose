import assert from "node:assert/strict";
import { test } from "node:test";
import { writePsdUint8Array } from "ag-psd";
import { parsePsd } from "../src/psd/read.ts";
import { curveLut } from "../src/composite/adjust.ts";
import { renderDocument } from "../src/composite/compose.ts";
import { fixtureDocument, solidLayer } from "./fixtures/synthetic.ts";

const SIZE = 8;
const points = (...pairs: [number, number][]) =>
  pairs.map(([input, output]) => ({ input, output }));
const level = (lut: Float32Array, i: number) => Math.round(lut[i]! * 255);

test("the identity curve leaves every value unchanged", () => {
  for (const lut of [
    curveLut(points([0, 0], [255, 255])),
    curveLut(points([0, 0], [100, 100], [255, 255])),
    curveLut([]),
  ]) {
    for (let i = 0; i < 256; i++) assert.equal(level(lut, i), i);
  }
});

test("a three-point curve follows the natural cubic spline through its points", () => {
  const lut = curveLut(points([0, 0], [128, 200], [255, 255]));
  // Worked by hand: the second derivative at the middle point is 3 * (55 / 127 - 200 / 128) / 255,
  // and the spline is linear interpolation plus the cubic correction on each side.
  assert.equal(level(lut, 128), 200);
  assert.equal(level(lut, 64), 114);
  assert.equal(level(lut, 192), 241);
});

test("a curve stays flat outside its first and last points", () => {
  const lut = curveLut(points([20, 40], [200, 180]));
  assert.equal(level(lut, 0), 40);
  assert.equal(level(lut, 255), 180);
});

test("a curves layer remaps the backdrop", () => {
  const backdrop = solidLayer("Background", [100, 150, 200, 255], {}, SIZE);
  const curves = {
    name: "Curves",
    adjustment: { type: "curves" as const, channels: [points([0, 50], [255, 255])] },
  };
  // A straight line from (0, 50) to (255, 255): v -> 50 + v * 205 / 255.
  const out = renderDocument(fixtureDocument([backdrop, curves], SIZE)).data;
  assert.deepEqual([...out.subarray(0, 4)], [130, 171, 211, 255]);
});

test("a fill layer without stored pixels paints its color over the document", () => {
  const fill = {
    name: "Fill",
    vectorFill: { type: "color" as const, color: { r: 255, g: 0, b: 0 } },
  };
  const out = renderDocument(
    fixtureDocument([solidLayer("Background", [255, 255, 255, 255], {}, SIZE), fill], SIZE),
  ).data;
  assert.deepEqual([...out.subarray(0, 4)], [255, 0, 0, 255]);
});

test("a pattern overlay tints the layer with its tile when the tile exists", () => {
  const overlay = (id: string) => ({
    ...solidLayer("Layer", [255, 255, 255, 255], {}, SIZE),
    effects: { patternOverlay: { enabled: true, opacity: 1, pattern: { name: "p", id } } },
  });
  const render = (id: string) => {
    const tile = {
      id: "tile",
      name: "p",
      bounds: { x: 0, y: 0, w: 1, h: 1 },
      data: new Uint8Array([0, 0, 255, 255]),
    };
    const doc = writePsdUint8Array({
      width: SIZE,
      height: SIZE,
      children: [overlay(id)],
      imageData: { width: SIZE, height: SIZE, data: new Uint8ClampedArray(SIZE * SIZE * 4) },
      patterns: [tile],
    } as never);
    return renderDocument(parsePsd(doc));
  };
  assert.deepEqual([...render("tile").data.subarray(0, 4)], [0, 0, 255, 255]);
  const missing = parsePsd(
    writePsdUint8Array({ width: SIZE, height: SIZE, children: [overlay("none")] } as never),
  );
  assert.ok(missing.warnings.some((w) => w.message.includes("without its pattern")));
});
