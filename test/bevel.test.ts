import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { writePsdUint8Array } from "ag-psd";
import type { Layer, LayerEffectBevel } from "ag-psd";
import "../src/psd/ag-runtime.ts";
import { Document } from "../src/document.ts";
import { renderDocument } from "../src/composite/compose.ts";
import { parsePsd } from "../src/psd/read.ts";
import { edgeDistance } from "../src/raster/distance.ts";
import { guid, pixel, solidLayer, writeFixture } from "./fixtures/synthetic.ts";

const SIZE = 32;
const GRAY: [number, number, number, number] = [128, 128, 128, 255];
/** The square the bevel is drawn on, `[left, top, right, bottom]`. */
const SQUARE: [number, number, number, number] = [8, 8, 24, 24];

function bevel(options: LayerEffectBevel = {}): LayerEffectBevel {
  return {
    enabled: true,
    style: "inner bevel",
    technique: "chisel hard",
    size: { units: "Pixels", value: 4 },
    strength: 1,
    angle: 120,
    altitude: 30,
    useGlobalLight: false,
    highlightBlendMode: "screen",
    shadowBlendMode: "multiply",
    highlightColor: { r: 255, g: 255, b: 255 },
    shadowColor: { r: 0, g: 0, b: 0 },
    highlightOpacity: 1,
    shadowOpacity: 1,
    ...options,
  };
}

/** A gray square with `effects` over a gray background, with the global light of the file. */
function square(effects: Layer["effects"], globalAngle?: number) {
  const bytes = writePsdUint8Array({
    width: SIZE,
    height: SIZE,
    ...(globalAngle !== undefined && { imageResources: { globalAngle, globalAltitude: 30 } }),
    children: [
      solidLayer("Background", GRAY, {}, SIZE),
      { ...solidLayer("Square", GRAY, { rect: SQUARE }, SIZE), effects },
    ],
  } as never);
  const doc = parsePsd(bytes);
  const raster = renderDocument(doc);
  return { doc, red: (x: number, y: number) => pixel(raster, x, y)[0]! };
}

test("an inner bevel lights the edges that face the light and darkens the others", () => {
  const { red } = square({ bevel: bevel() });
  // The light comes from 120 degrees: up and to the left, y down.
  assert.ok(red(16, 8) > 128, "top edge lit");
  assert.ok(red(8, 16) > 128, "left edge lit");
  assert.ok(red(16, 23) < 128, "bottom edge in shadow");
  assert.ok(red(23, 16) < 128, "right edge in shadow");
  assert.equal(red(16, 16), 128, "flat center untouched");
  assert.equal(red(4, 16), 128, "nothing outside the layer");
});

test("an outer bevel changes nothing inside the layer", () => {
  const { red } = square({ bevel: bevel({ style: "outer bevel" }) });
  for (let y = SQUARE[1]; y < SQUARE[3]; y++) {
    for (let x = SQUARE[0]; x < SQUARE[2]; x++) assert.equal(red(x, y), 128, `${x},${y}`);
  }
  assert.ok(red(6, 16) > 128, "lit left of the layer");
  assert.ok(red(25, 16) < 128, "shadow right of the layer");
});

test("direction down swaps the highlight and the shadow", () => {
  const { red } = square({ bevel: bevel({ direction: "down" }) });
  assert.ok(red(16, 8) < 128);
  assert.ok(red(16, 23) > 128);
});

test("a bevel that uses the global light follows the document's angle", () => {
  // At -60 degrees the light comes from down and to the right.
  const { red } = square({ bevel: bevel({ useGlobalLight: true, angle: 120 }) }, -60);
  assert.ok(red(16, 23) > 128, "bottom edge lit");
  assert.ok(red(16, 8) < 128, "top edge in shadow");
});

test("a disabled bevel, or disabled layer effects, draw nothing", () => {
  for (const effects of [
    { bevel: bevel({ enabled: false }) },
    { disabled: true, bevel: bevel() },
  ]) {
    const { red } = square(effects);
    assert.equal(red(16, 8), 128);
    assert.equal(red(16, 23), 128);
  }
});

test("every drawn bevel is approximate, a stroke emboss is unsupported", () => {
  const messages = (b: LayerEffectBevel) => square({ bevel: b }).doc.warnings.map((w) => w.message);
  assert.deepEqual(messages(bevel()), ['approximate: bevel and emboss on "Square"']);
  assert.deepEqual(messages(bevel({ technique: "chisel soft", useTexture: true })), [
    'approximate: bevel and emboss on "Square"',
    'approximate: bevel and emboss chisel soft, texture on "Square"',
  ]);
  const stroke = square({ bevel: bevel({ style: "stroke emboss" }) });
  assert.deepEqual(
    stroke.doc.warnings.map((w) => w.message),
    ['unsupported: stroke emboss on "Square"'],
  );
  assert.equal(stroke.red(16, 8), 128);
});

test("a bevel on a group is unsupported and draws nothing", () => {
  const bytes = writePsdUint8Array({
    width: SIZE,
    height: SIZE,
    children: [
      solidLayer("Background", GRAY, {}, SIZE),
      {
        name: "Group",
        effects: { bevel: bevel() },
        children: [solidLayer("Square", GRAY, { rect: SQUARE }, SIZE)],
      },
    ],
  } as never);
  const doc = parsePsd(bytes);
  assert.deepEqual(
    doc.warnings.map((w) => w.message),
    ['unsupported: bevel and emboss of a group on "Group"'],
  );
  assert.equal(pixel(renderDocument(doc), 16, 8)[0], 128);
});

test("a bevel on an adjustment layer is unsupported and draws nothing", () => {
  const bytes = writePsdUint8Array({
    width: SIZE,
    height: SIZE,
    children: [
      solidLayer("Background", GRAY, {}, SIZE),
      {
        name: "Levels",
        adjustment: { type: "levels", channels: [] },
        effects: { bevel: bevel() },
      },
    ],
  } as never);
  const doc = parsePsd(bytes);
  assert.deepEqual(
    doc.warnings.map((w) => w.message),
    ['unsupported: bevel and emboss of an adjustment layer on "Levels"'],
  );
  assert.equal(pixel(renderDocument(doc), 16, 8)[0], 128);
});

/** The distance from each pixel to the nearest pixel of the other side, by brute force. */
function bruteDistances(inside: boolean[], width: number) {
  return inside.map((self, i) => {
    let best = Infinity;
    for (const [j, other] of inside.entries()) {
      if (other === self) continue;
      const dx = (i % width) - (j % width);
      const dy = Math.floor(i / width) - Math.floor(j / width);
      best = Math.min(best, Math.hypot(dx, dy));
    }
    return best;
  });
}

test("edge distances are exact on a disk and a square", () => {
  const width = 11;
  const shapes = [
    (x: number, y: number) => (x - 5) ** 2 + (y - 5) ** 2 <= 10,
    (x: number, y: number) => x >= 3 && x < 8 && y >= 2 && y < 9,
  ];
  for (const shape of shapes) {
    const inside = Array.from({ length: width * width }, (_, i) =>
      shape(i % width, Math.floor(i / width)),
    );
    const alpha = inside.map((v) => (v ? 1 : 0));
    const found = {
      inside: edgeDistance(alpha, width, width, "inside"),
      outside: edgeDistance(alpha, width, width, "outside"),
    };
    for (const [i, expected] of bruteDistances(inside, width).entries()) {
      const actual = inside[i] ? found.inside[i]! : found.outside[i]!;
      assert.ok(Math.abs(actual - expected) < 1e-5, `pixel ${i}: ${actual} vs ${expected}`);
      assert.equal(inside[i] ? found.outside[i] : found.inside[i], 0);
    }
  }
});

test("a replaced smart object gets the relief of its new shape", async () => {
  const path = await writeFixture([
    solidLayer("Background", GRAY),
    {
      ...solidLayer("Logo", GRAY, { rect: [8, 8, 48, 48] }),
      effects: { bevel: bevel() },
      placedLayer: {
        id: guid(1),
        placed: guid(2),
        type: "raster",
        transform: [8, 8, 48, 8, 48, 48, 8, 48],
        width: 40,
        height: 40,
        warp: { style: "none" },
      },
    },
  ]);
  const logo = join(dirname(path), "logo.svg");
  const doc = await Document.open(path);
  await doc.replaceSmartObject("Logo", "#808080");
  assert.ok(pixel(doc.render(), 28, 8)[0]! > 128, "lit top edge of the full content");
  // Half the width, centered: the new top-left corner is at (18, 18).
  await writeFile(
    logo,
    `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect x="10" y="10" width="20" height="20" fill="#808080"/></svg>`,
  );
  await doc.replaceSmartObject("Logo", logo);
  const raster = doc.render();
  assert.equal(pixel(raster, 28, 8)[0], 128, "no relief left on the old edge");
  assert.ok(pixel(raster, 28, 18)[0]! > 128, "lit top edge of the new shape");
  assert.ok(pixel(raster, 28, 37)[0]! < 128, "bottom edge of the new shape in shadow");
});

test("an inner bevel does not light the edge of the document that cuts a larger smart object", async () => {
  const path = await writeFixture([
    solidLayer("Background", GRAY),
    {
      ...solidLayer("Logo", GRAY, { rect: [-8, -8, 72, 72] }),
      effects: { bevel: bevel() },
      placedLayer: {
        id: guid(1),
        placed: guid(2),
        type: "raster",
        transform: [-8, -8, 72, -8, 72, 72, -8, 72],
        width: 80,
        height: 80,
        warp: { style: "none" },
      },
    },
  ]);
  const doc = await Document.open(path);
  await doc.replaceSmartObject("Logo", "#808080");
  const raster = doc.render();
  for (const [x, y] of [
    [32, 0],
    [0, 32],
    [32, 63],
    [63, 32],
  ] as const) {
    assert.deepEqual(pixel(raster, x, y), [128, 128, 128, 255], `${x},${y}`);
  }
});
