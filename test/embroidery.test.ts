import assert from "node:assert/strict";
import { test } from "node:test";
import { embroider } from "../src/raster/embroidery.ts";
import { pixel, rasterFrom } from "./fixtures/synthetic.ts";

const GRAY: [number, number, number, number] = [200, 200, 200, 255];
const CLEAR: [number, number, number, number] = [0, 0, 0, 0];

/** An opaque square of `size` pixels in a transparent raster, `pad` pixels from each side. */
function square(size: number, pad: number) {
  const inside = (v: number) => v >= pad && v < pad + size;
  return rasterFrom(size + 2 * pad, size + 2 * pad, (x, y) =>
    inside(x) && inside(y) ? GRAY : CLEAR,
  );
}

test("the shape of the logo is kept, and only the shadow adds pixels around it", () => {
  const pad = 20;
  const size = 40;
  const source = square(size, pad);
  const out = embroider(source, { thread: 3, angle: 45 });
  for (let y = 0; y < out.height; y++) {
    for (let x = 0; x < out.width; x++) {
      const was = pixel(source, x, y)[3]!;
      const now = pixel(out, x, y)[3]!;
      if (was === 255) assert.equal(now, 255, `inside ${x},${y}`);
      else assert.ok(now <= Math.round(0.35 * 255), `outside ${x},${y}: ${now}`);
    }
  }
});

test("the stitches repeat with the thread width, across the threads", () => {
  const thread = 4;
  const out = embroider(
    rasterFrom(160, 64, () => GRAY),
    { thread, angle: 0 },
  );
  // Far from the edges the dome is flat. Rows at 1 and 2 of a thread are its crown (0.98 of the
  // color), rows at 0 and 3 its flanks (0.82): the pattern holds at the same phase on every thread.
  const rowMean = (y: number) => {
    let sum = 0;
    for (let x = 60; x < 100; x++) sum += pixel(out, x, y)[0]!;
    return sum / 40;
  };
  const crown: number[] = [];
  const flank: number[] = [];
  for (let y = 24; y < 40; y++)
    (y % thread === 1 || y % thread === 2 ? crown : flank).push(rowMean(y));
  const mean = (values: number[]) => values.reduce((a, b) => a + b) / values.length;
  const ratio = mean(flank) / mean(crown);
  assert.ok(ratio > 0.78 && ratio < 0.89, `flank over crown: ${ratio}`);
  for (const values of [crown, flank]) {
    assert.ok(Math.max(...values) - Math.min(...values) < 0.1 * 200, `spread ${values}`);
  }
});

test("the shadow falls to the lower right only", () => {
  const pad = 20;
  const size = 40;
  const out = embroider(square(size, pad), { thread: 4, angle: 45 });
  let upperLeft = 0;
  let lowerRight = 0;
  for (let k = 0; k < size; k++) {
    for (let d = 1; d <= 4; d++) {
      upperLeft += pixel(out, pad + k, pad - d)[3]! + pixel(out, pad - d, pad + k)[3]!;
      lowerRight +=
        pixel(out, pad + k, pad + size - 1 + d)[3]! + pixel(out, pad + size - 1 + d, pad + k)[3]!;
    }
  }
  assert.ok(lowerRight > 0 && lowerRight > 3 * upperLeft, `${lowerRight} against ${upperLeft}`);
});

test("the same content gives the same stitching", () => {
  const source = square(30, 10);
  const first = embroider(source, { thread: 2, angle: 30 });
  assert.deepEqual(embroider(source, { thread: 2, angle: 30 }), first);
  assert.notDeepEqual(embroider(source, { thread: 2, angle: 60 }).data, first.data);
});
