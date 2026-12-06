import assert from "node:assert/strict";
import { test } from "node:test";
import { writePsdUint8Array } from "ag-psd";
import { parsePsd } from "../src/psd/read.ts";
import { curveLut } from "../src/composite/adjust.ts";
import { toSrgb } from "../src/psd/color.ts";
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

const photoFilterDoc = (
  color: { r: number; g: number; b: number } | { l: number; a: number; b: number },
  preserveLuminosity: boolean,
  density = 1,
) => {
  const backdrop = solidLayer("Background", [200, 100, 50, 255], {}, SIZE);
  const filter = {
    name: "Photo Filter",
    adjustment: { type: "photo filter" as const, color, density, preserveLuminosity },
  };
  return fixtureDocument([backdrop, filter], SIZE);
};
const firstPixel = (doc: ReturnType<typeof fixtureDocument>) => [
  ...renderDocument(doc).data.subarray(0, 4),
];

test("a photo filter multiplies the backdrop by its color, by density", () => {
  // Filter (255, 128, 0) at 50%: each channel is scaled by 0.5 + 0.5 * filter, that is
  // 1, 0.75098 and 0.5.
  const doc = photoFilterDoc({ r: 255, g: 128, b: 0 }, false, 0.5);
  assert.deepEqual(firstPixel(doc), [200, 75, 25, 255]);
});

test("a photo filter with preserve luminosity keeps the luminance of the backdrop", () => {
  // Luminance 0.3 R + 0.59 G + 0.11 B: 124.5 before, 107.058 after the filter above. The
  // difference, 17.442, is added to every channel.
  const doc = photoFilterDoc({ r: 255, g: 128, b: 0 }, true, 0.5);
  assert.deepEqual(firstPixel(doc), [217, 93, 42, 255]);
});

test("a photo filter reads a Lab color", () => {
  // L* 50 with no chroma is the gray 0.46625 (sRGB), whichever the white point.
  const doc = photoFilterDoc({ l: 0.5, a: 0, b: 0 }, false);
  assert.deepEqual(firstPixel(doc), [93, 47, 23, 255]);
  // Preserving the luminosity: the gray gives 93.25, 46.625, 23.31 (luminance 58.05), and
  // 124.5 - 58.05 = 66.45 is added to each.
  assert.deepEqual(firstPixel(photoFilterDoc({ l: 0.5, a: 0, b: 0 }, true)), [160, 113, 90, 255]);
});

test("Lab D50 colors convert to sRGB on both signs of a and b", () => {
  // sRGB red and green seen from the D50 white point (reference values).
  const red = toSrgb({ l: 0.5429, a: 80.8 / 127, b: 69.89 / 127 })!;
  const green = toSrgb({ l: 0.8782, a: -79.29 / 128, b: 80.99 / 127 })!;
  for (const [got, want] of [
    [red, [1, 0, 0]],
    [green, [0, 1, 0]],
  ] as const) {
    got.forEach((v, i) => assert.ok(Math.abs(v - want[i]!) < 0.01, `${got} vs ${want}`));
  }
});

test("a photo filter is reported as approximate, not unsupported", () => {
  const { warnings } = photoFilterDoc({ r: 255, g: 128, b: 0 }, false);
  assert.ok(warnings.some((w) => w.message.includes("approximate: photo filter adjustment")));
  assert.ok(!warnings.some((w) => w.message.includes("unsupported: photo filter")));
});
