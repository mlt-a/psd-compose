import assert from "node:assert/strict";
import { test } from "node:test";
import type { BlendMode } from "ag-psd";
import { blendColors, blendRow, blendFunction } from "../src/composite/blend.ts";

const backdrop = [0.8, 0.5, 0.2] as const;
const source = [0.4, 0.7, 0.6] as const;

// Worked out by hand from the W3C Compositing formulas, one row per mode.
const expected: [BlendMode, [number, number, number]][] = [
  ["darken", [0.4, 0.5, 0.2]],
  ["multiply", [0.32, 0.35, 0.12]],
  ["color burn", [0.5, 0.285714, 0]],
  ["linear burn", [0.2, 0.2, 0]],
  ["lighten", [0.8, 0.7, 0.6]],
  ["screen", [0.88, 0.85, 0.68]],
  ["color dodge", [1, 1, 0.5]],
  ["linear dodge", [1, 1, 0.8]],
  ["overlay", [0.76, 0.7, 0.24]],
  ["soft light", [0.768, 0.582843, 0.2496]],
  ["hard light", [0.64, 0.7, 0.36]],
  ["vivid light", [0.75, 0.833333, 0.25]],
  ["linear light", [0.6, 0.9, 0.4]],
  ["pin light", [0.8, 0.5, 0.2]],
  ["hard mix", [1, 1, 0]],
  ["difference", [0.4, 0.2, 0.4]],
  ["exclusion", [0.56, 0.5, 0.56]],
  ["subtract", [0.4, 0, 0]],
  ["divide", [1, 0.714286, 0.333333]],
  // Channel sums: backdrop 1.5, source 1.7.
  ["darker color", [0.8, 0.5, 0.2]],
  ["lighter color", [0.4, 0.7, 0.6]],
  ["hue", [0.159, 0.759, 0.559]],
  ["saturation", [0.6785, 0.5285, 0.3785]],
  ["color", [0.358, 0.658, 0.558]],
  ["luminosity", [0.842, 0.542, 0.242]],
];

for (const [mode, want] of expected) {
  test(`blend mode ${mode}`, () => {
    const got = blendColors(mode, backdrop, source);
    want.forEach((value, c) => assert.ok(Math.abs(got[c]! - value) < 1e-5, `${mode}[${c}]`));
  });
}

test("normal and pass through have no blend function", () => {
  assert.equal(blendFunction("normal"), undefined);
  assert.equal(blendFunction("pass through"), undefined);
});

test("normal blending mixes premultiplied backdrop and straight source", () => {
  const dst = Float32Array.from([0, 0, 1, 1]);
  blendRow(dst, 0, Float32Array.from([1, 0, 0, 0.5]), 0, 1, undefined, false);
  assert.deepEqual([...dst], [0.5, 0, 0.5, 1]);
});

test("a blend mode fades in with the backdrop alpha", () => {
  // Half-transparent backdrop (0.8, 0.5, 0.2): the source shows through by 1 - 0.5.
  const dst = Float32Array.from([0.4, 0.25, 0.1, 0.5]);
  blendRow(dst, 0, Float32Array.from([...source, 1]), 0, 1, blendFunction("multiply"), false);
  [0.36, 0.525, 0.36, 1].forEach((v, i) => assert.ok(Math.abs(dst[i]! - v) < 1e-6));
});

test("atop keeps the backdrop alpha", () => {
  const dst = Float32Array.from([0.4, 0.25, 0.1, 0.5]);
  blendRow(dst, 0, Float32Array.from([...source, 0.5]), 0, 1, undefined, true);
  [0.3, 0.3, 0.2, 0.5].forEach((v, i) => assert.ok(Math.abs(dst[i]! - v) < 1e-6));
});
