import assert from "node:assert/strict";
import { test } from "node:test";
import type { PixelData } from "ag-psd";
import { QuarterGrid, verifyDocument } from "../src/verify.ts";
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

/** A smooth texture sampled at a sub-pixel offset, as a grid of premultiplied opaque pixels. */
function textureGrid(shiftX: number): QuarterGrid {
  const size = 64;
  const grid = new QuarterGrid(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x + 0.5 + shiftX;
      const value = (phase: number) =>
        127.5 + 30 * Math.sin(u * 0.45 + phase) + 30 * Math.sin(y * 0.4 + u * 0.15 + phase * 2);
      grid.add(x, y, value(0), value(1), value(2), 255);
    }
  }
  return grid;
}

test("quarter PSNR: identical images are infinite", () => {
  assert.equal(textureGrid(0).psnr(textureGrid(0)), null);
});

test("quarter PSNR: a 2 px shift fails the 33 dB bar, a 0.5 px shift passes it", () => {
  const shifted2 = textureGrid(0).psnr(textureGrid(2));
  const shifted05 = textureGrid(0).psnr(textureGrid(0.5));
  assert.ok(shifted2 !== null && shifted2 < 33, `2 px: ${shifted2}`);
  assert.ok(shifted05 !== null && shifted05 > 33, `0.5 px: ${shifted05}`);
});
