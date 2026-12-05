import assert from "node:assert/strict";
import { test } from "node:test";
import type { PixelData } from "ag-psd";
import { verifyDocument } from "../src/verify.ts";
import { fixtureDocument, solidLayer } from "./fixtures/synthetic.ts";

const SIZE = 8;

/** Gray everywhere, red on the left half. */
function layers() {
  return [
    solidLayer("Background", [200, 200, 200, 255], {}, SIZE),
    solidLayer("Red", [255, 0, 0, 255], { rect: [0, 0, 4, SIZE] }, SIZE),
  ];
}

function preview(fill: (x: number) => number[]): PixelData {
  const data = new Uint8ClampedArray(SIZE * SIZE * 4);
  for (let i = 0; i < SIZE * SIZE; i++) data.set(fill(i % SIZE), i * 4);
  return { width: SIZE, height: SIZE, data };
}

test("a preview equal to the render gives an infinite PSNR and no caveat", () => {
  const stored = preview((x) => (x < 4 ? [255, 0, 0, 255] : [200, 200, 200, 255]));
  const result = verifyDocument(fixtureDocument(layers(), SIZE, stored));
  assert.equal(result.available, true);
  assert.equal(result.psnr, null);
  assert.equal(result.maxError, 0);
  assert.equal(result.caveat, undefined);
});

test("a preview that differs from the render reports an error", () => {
  const stored = preview((x) => (x < 4 ? [255, 0, 0, 255] : [100, 100, 100, 255]));
  const result = verifyDocument(fixtureDocument(layers(), SIZE, stored));
  assert.equal(result.available, true);
  assert.equal(result.maxError, 100);
  assert.ok(result.psnr !== null && Number.isFinite(result.psnr));
});

test("a uniform preview is reported as blank, not compared", () => {
  const stored = preview(() => [255, 255, 255, 255]);
  const result = verifyDocument(fixtureDocument(layers(), SIZE, stored));
  assert.equal(result.available, false);
  assert.match(result.caveat ?? "", /blank/);
});
