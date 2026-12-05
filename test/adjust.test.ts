import assert from "node:assert/strict";
import { test } from "node:test";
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

test("a curves layer remaps the backdrop and an identity one changes nothing", () => {
  const render = (channel: [number, number][]) =>
    renderDocument(
      fixtureDocument(
        [
          solidLayer("Background", [100, 150, 200, 255], {}, SIZE),
          {
            name: "Curves",
            adjustment: { type: "curves", channels: [points(...channel)] },
          },
        ],
        SIZE,
      ),
    ).data;
  assert.deepEqual(
    [
      ...render([
        [0, 0],
        [255, 255],
      ]).subarray(0, 4),
    ],
    [100, 150, 200, 255],
  );
  // A straight line from (0, 50) to (255, 255): v -> 50 + v * 205 / 255.
  const lifted = render([
    [0, 50],
    [255, 255],
  ]);
  assert.deepEqual([...lifted.subarray(0, 4)], [130, 171, 211, 255]);
});
