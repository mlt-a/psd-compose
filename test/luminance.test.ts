import assert from "node:assert/strict";
import { test } from "node:test";
import type { Raster } from "../src/raster/buffer.ts";
import { luminanceMap, meanLuminance } from "../src/raster/luminance.ts";

/** A raster where `color(x, y)` gives the RGBA of each pixel. */
function raster(
  width: number,
  height: number,
  color: (x: number, y: number) => [number, number, number, number],
): Raster {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(color(x, y), (y * width + x) * 4);
  }
  return { width, height, data };
}

const opaque = (width: number, height: number) => raster(width, height, () => [0, 0, 0, 255]);

test("a uniform source gives a map of 128 everywhere", () => {
  const source = raster(8, 8, () => [90, 140, 200, 255]);
  const mean = meanLuminance(source, [opaque(8, 8)])!;
  const map = luminanceMap(source, { blur: 2, mean });
  for (let i = 0; i < 64; i++) assert.equal(map.data[i * 4], 128);
});

test("the map is 128 outside the source, however bright the source is", () => {
  const source = raster(8, 4, (x) => (x < 4 ? [255, 255, 255, 255] : [0, 0, 0, 0]));
  const map = luminanceMap(source, { blur: 0, mean: 0 });
  assert.equal(map.data[1 * 4], 255);
  assert.equal(map.data[6 * 4], 128);
});

test("a luminance step is a step of the map, in red and green, relative to the mean", () => {
  const source = raster(4, 1, (x) => (x < 2 ? [100, 100, 100, 255] : [200, 200, 200, 255]));
  const mean = meanLuminance(source, [opaque(4, 1)])!;
  assert.equal(mean, 150);
  const map = luminanceMap(source, { blur: 0, mean });
  const channels = (x: number) => [...map.data.subarray(x * 4, x * 4 + 4)];
  assert.deepEqual(channels(0), [78, 78, 78, 255]);
  assert.deepEqual(channels(3), [178, 178, 178, 255]);
});

test("the mean counts the source alpha and only the covered pixels", () => {
  const pixels: [number, number, number, number][] = [
    [0, 0, 0, 255],
    [200, 200, 200, 255],
    [200, 200, 200, 0],
    [100, 100, 100, 255],
  ];
  const source = raster(4, 1, (x) => pixels[x]!);
  // Pixel 0 is not covered, pixel 2 has no alpha: only pixels 1 and 3 weigh.
  const covered = raster(4, 1, (x) => [0, 0, 0, x === 0 ? 0 : 255]);
  assert.equal(meanLuminance(source, [covered]), 150);
  assert.equal(meanLuminance(source, [raster(4, 1, () => [0, 0, 0, 0])]), undefined);
});

test("a blur spreads the step over its neighbors", () => {
  const source = raster(16, 1, (x) => (x < 8 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
  const sharp = luminanceMap(source, { blur: 0, mean: 127.5 });
  const soft = luminanceMap(source, { blur: 2, mean: 127.5 });
  assert.ok(sharp.data[7 * 4]! <= 1);
  assert.ok(soft.data[7 * 4]! > sharp.data[7 * 4]! + 20);
  assert.ok(soft.data[8 * 4]! < sharp.data[8 * 4]! - 20);
});
