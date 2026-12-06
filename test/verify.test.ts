import assert from "node:assert/strict";
import { test } from "node:test";
import type { PixelData } from "ag-psd";
import type { MaskPlane } from "../src/composite/mask.ts";
import {
  DOCUMENT_PSNR_MIN,
  IDENTICAL_DB,
  LAYER_PSNR_MIN,
  QuarterGrid,
  comparePixels,
  verifyDocument,
} from "../src/verify.ts";
import type { LayerVerification } from "../src/verify.ts";
import { formatVerify } from "../src/report.ts";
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

test("a preview equal to the render reads as identical and passes, with no caveat", () => {
  const stored = preview((x) => (x < 4 ? [255, 0, 0, 255] : [200, 200, 200, 255]));
  const result = verifyDocument(fixtureDocument(layers(), SIZE, stored));
  assert.equal(result.available, true);
  assert.equal(result.psnr, IDENTICAL_DB);
  assert.equal(result.passed, true);
  assert.equal(result.maxError, 0);
  assert.equal(result.caveat, undefined);
});

test("a preview that differs from the render reports an error", () => {
  const stored = preview((x) => (x < 4 ? [255, 0, 0, 255] : [100, 100, 100, 255]));
  const result = verifyDocument(fixtureDocument(layers(), SIZE, stored));
  assert.equal(result.available, true);
  assert.equal(result.maxError, 100);
  assert.ok(result.psnr !== null && result.psnr < IDENTICAL_DB);
  assert.equal(result.passed, false);
});

test("a uniform preview is reported as blank, not compared", () => {
  const stored = preview(() => [255, 255, 255, 255]);
  const result = verifyDocument(fixtureDocument(layers(), SIZE, stored));
  assert.equal(result.available, false);
  assert.equal(result.passed, null);
  assert.equal(result.psnr, null);
  assert.match(result.caveat ?? "", /blank/);
});

test("formatVerify ends with the verdict against the document bar", () => {
  const stored = preview((x) => (x < 4 ? [255, 0, 0, 255] : [100, 100, 100, 255]));
  const result = verifyDocument(fixtureDocument(layers(), SIZE, stored));
  assert.match(
    formatVerify(result),
    new RegExp(`Fidelity: document is below ${DOCUMENT_PSNR_MIN} dB`),
  );
  const equal = preview((x) => (x < 4 ? [255, 0, 0, 255] : [200, 200, 200, 255]));
  const passing = verifyDocument(fixtureDocument(layers(), SIZE, equal));
  assert.match(
    formatVerify(passing),
    new RegExp(`Fidelity: document reaches ${DOCUMENT_PSNR_MIN} dB`),
  );
});

function layerResult(selector: string, overrides: Partial<LayerVerification>): LayerVerification {
  return {
    id: 1,
    name: selector,
    selector,
    kind: "plain",
    filters: [],
    available: true,
    psnr: 40,
    psnrQuarter: 40,
    psnrQuarterVisible: 40,
    passed: true,
    maxError: 1,
    pixels: 10,
    ...overrides,
  };
}

test("formatVerify counts the compared smart objects and names those below the bar", () => {
  const stored = preview((x) => (x < 4 ? [255, 0, 0, 255] : [200, 200, 200, 255]));
  const result = verifyDocument(fixtureDocument(layers(), SIZE, stored));
  const text = formatVerify(result, [
    layerResult("Logo", {}),
    layerResult("Cup", { psnrQuarterVisible: 20, passed: false }),
    layerResult("Gone", { available: false, reason: "no content", passed: null }),
  ]);
  assert.match(text, /Cup \[plain\] FAIL/);
  assert.match(text, /Logo \[plain\] pass/);
  assert.match(
    text,
    new RegExp(
      `Fidelity: document reaches ${DOCUMENT_PSNR_MIN} dB at 1/4; 1 of 2 compared smart objects reach ${LAYER_PSNR_MIN} dB visible at 1/4 \\(below: Cup\\)`,
    ),
  );
});

test("formatVerify says so when no smart object could be compared", () => {
  const stored = preview((x) => (x < 4 ? [255, 0, 0, 255] : [200, 200, 200, 255]));
  const result = verifyDocument(fixtureDocument(layers(), SIZE, stored));
  const text = formatVerify(result, [
    layerResult("Gone", { available: false, reason: "no content", passed: null }),
  ]);
  assert.match(text, /; no smart object compared$/);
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

test("quarter PSNR: identical images read IDENTICAL_DB", () => {
  assert.equal(textureGrid(0).psnr(textureGrid(0)), IDENTICAL_DB);
});

test("quarter PSNR: a 2 px shift fails the layer bar, a 0.5 px shift passes it", () => {
  const shifted2 = textureGrid(0).psnr(textureGrid(2));
  const shifted05 = textureGrid(0).psnr(textureGrid(0.5));
  assert.ok(shifted2 < LAYER_PSNR_MIN, `2 px: ${shifted2}`);
  assert.ok(shifted05 > LAYER_PSNR_MIN, `0.5 px: ${shifted05}`);
});

/** A gray image of `size` px, with a 2 px bright stripe at column 8 when `stripe` is set. */
function placedImage(size: number, stripe: boolean) {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const bright = stripe && i % size >= 8 && i % size < 10;
    data.set([bright ? 255 : 100, bright ? 255 : 100, bright ? 255 : 100, 255], i * 4);
  }
  return { image: { width: size, height: size, data }, left: 0, top: 0 };
}

/** A mask without pixels: its constant value (0 hides, 255 shows) applies everywhere. */
function constantMask(value: 0 | 255): MaskPlane {
  const lut = Float32Array.from({ length: 256 }, (_, v) => v / 255);
  return { left: 0, top: 0, width: 0, height: 0, data: [], stride: 1, lut, outside: value };
}

test("visible PSNR ignores a difference under a hiding mask, the raw one does not", () => {
  const size = 32;
  const region = { left: 0, top: 0, right: size, bottom: size };
  const doc = { width: size, height: size };
  const [ours, theirs] = [placedImage(size, true), placedImage(size, false)];
  const hidden = comparePixels(ours, theirs, region, [constantMask(0)], doc);
  assert.equal(hidden.psnrQuarterVisible, IDENTICAL_DB);
  assert.ok(hidden.psnrQuarter < LAYER_PSNR_MIN, `raw: ${hidden.psnrQuarter}`);
});

test("visible PSNR keeps a difference under a white mask", () => {
  const size = 32;
  const region = { left: 0, top: 0, right: size, bottom: size };
  const doc = { width: size, height: size };
  const [ours, theirs] = [placedImage(size, true), placedImage(size, false)];
  const shown = comparePixels(ours, theirs, region, [constantMask(255)], doc);
  assert.ok(shown.psnrQuarter < LAYER_PSNR_MIN, `raw: ${shown.psnrQuarter}`);
  assert.ok(shown.psnrQuarterVisible < LAYER_PSNR_MIN, `visible: ${shown.psnrQuarterVisible}`);
});
