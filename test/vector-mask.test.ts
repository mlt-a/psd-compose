import assert from "node:assert/strict";
import { test } from "node:test";
import type { Layer } from "ag-psd";
import { renderDocument } from "../src/composite/compose.ts";
import { fixtureDocument, solidLayer } from "./fixtures/synthetic.ts";

const SIZE = 8;

/** A rectangular closed path with sharp corners (handles on the anchors). */
function rectangle(left: number, top: number, right: number, bottom: number) {
  const knot = (x: number, y: number) => ({ linked: false, points: [x, y, x, y, x, y] });
  return {
    open: false,
    fillRule: "non-zero" as const,
    knots: [knot(left, top), knot(right, top), knot(right, bottom), knot(left, bottom)],
  };
}

function render(layer: Layer) {
  const background = solidLayer("Background", [255, 255, 255, 255], {}, SIZE);
  return renderDocument(fixtureDocument([background, layer], SIZE)).data;
}

test("a square vector mask hides what a square pixel mask hides", () => {
  const vector = {
    ...solidLayer("Red", [255, 0, 0, 255], {}, SIZE),
    vectorMask: { paths: [rectangle(2, 2, 6, 6)] },
  };
  const pixel = solidLayer("Red", [255, 0, 0, 255], {
    mask: { rect: [2, 2, 6, 6], value: 255, defaultColor: 0 },
  });
  const a = render(vector);
  const b = render(pixel);
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i]! - b[i]!) <= 1, `byte ${i}`);
  // Inside is red, outside is the white background.
  assert.deepEqual([...a.subarray((3 * SIZE + 3) * 4, (3 * SIZE + 3) * 4 + 3)], [255, 0, 0]);
  assert.deepEqual([...a.subarray(0, 3)], [255, 255, 255]);
});

test("a vector mask edge inside a pixel is antialiased", () => {
  const half = {
    ...solidLayer("Red", [255, 0, 0, 255], {}, SIZE),
    vectorMask: { paths: [rectangle(2.5, 2, 6, 6)] },
  };
  const out = render(half);
  // Half red over white at the edge column: green and blue drop to about 128.
  const edge = (3 * SIZE + 2) * 4;
  assert.ok(Math.abs(out[edge + 1]! - 128) <= 2, `edge green ${out[edge + 1]}`);
});

test("an inverted vector mask hides the inside", () => {
  const inverted = {
    ...solidLayer("Red", [255, 0, 0, 255], {}, SIZE),
    vectorMask: { paths: [rectangle(2, 2, 6, 6)], invert: true },
  };
  const out = render(inverted);
  assert.deepEqual([...out.subarray((3 * SIZE + 3) * 4, (3 * SIZE + 3) * 4 + 3)], [255, 255, 255]);
  assert.deepEqual([...out.subarray(0, 3)], [255, 0, 0]);
});
