import assert from "node:assert/strict";
import { test } from "node:test";
import type { Layer } from "ag-psd";
import { renderDocument } from "../src/composite/compose.ts";
import { fixtureDocument, solidLayer } from "./fixtures/synthetic.ts";

const SIZE = 8;

/** Renders the layers (written bottom to top) and reads one pixel. */
function render(layers: Layer[]) {
  const raster = renderDocument(fixtureDocument(layers, SIZE));
  return (x: number, y: number) => {
    const i = (y * SIZE + x) * 4;
    return [...raster.data.subarray(i, i + 4)];
  };
}

function near(actual: number[], expected: number[], tolerance = 1) {
  expected.forEach((value, i) =>
    assert.ok(Math.abs(actual[i]! - value) <= tolerance, `channel ${i}: ${actual} vs ${expected}`),
  );
}

const background = () => solidLayer("Background", [200, 200, 200, 255], {}, SIZE);

test("a pass-through group multiplies against the canvas, an isolated one does not", () => {
  const child = () => solidLayer("Shade", [100, 100, 100, 255], { blendMode: "multiply" }, SIZE);
  const passThrough = render([
    background(),
    { name: "Group", blendMode: "pass through", children: [child()] },
  ]);
  // 200 * 100 / 255
  near(passThrough(0, 0), [78, 78, 78, 255]);

  const isolated = render([
    background(),
    { name: "Group", blendMode: "normal", children: [child()] },
  ]);
  // Multiplying against the empty group leaves the child as is.
  near(isolated(0, 0), [100, 100, 100, 255]);
});

test("a pass-through group opacity interpolates between before and after", () => {
  const out = render([
    background(),
    {
      name: "Group",
      blendMode: "pass through",
      opacity: 0.5,
      children: [solidLayer("Shade", [100, 100, 100, 255], { blendMode: "multiply" }, SIZE)],
    },
  ]);
  near(out(0, 0), [139, 139, 139, 255]);
});

test("clipped layers use the base alpha once", () => {
  const rect: [number, number, number, number] = [0, 0, 4, SIZE];
  const out = render([
    background(),
    // Base is half transparent on the left half only.
    solidLayer("Base", [0, 0, 0, 128], { rect }, SIZE),
    solidLayer("Paint", [255, 0, 0, 255], { clipping: true }, SIZE),
  ]);
  // Alpha applied once: half red over 200 gray. Applied twice it would be a quarter red.
  near(out(1, 1), [227, 100, 100, 255]);
  // The clipped layer does not paint outside the base.
  near(out(6, 1), [200, 200, 200, 255]);
});

test("a base opacity fades the whole clipped stack", () => {
  const out = render([
    background(),
    solidLayer("Base", [0, 0, 0, 255], { opacity: 0.5 }, SIZE),
    solidLayer("Paint", [255, 0, 0, 255], { clipping: true }, SIZE),
  ]);
  near(out(0, 0), [228, 100, 100, 255]);
});

test("outside the mask bounds the default color decides", () => {
  const mask = (defaultColor: number) => ({
    rect: [2, 2, 4, 4] as [number, number, number, number],
    value: 0,
    defaultColor,
  });
  const visibleOutside = render([
    background(),
    solidLayer("Red", [255, 0, 0, 255], { mask: mask(255) }, SIZE),
  ]);
  near(visibleOutside(0, 0), [255, 0, 0, 255]);
  near(visibleOutside(3, 3), [200, 200, 200, 255]);

  const hiddenOutside = render([
    background(),
    solidLayer("Red", [255, 0, 0, 255], { mask: { ...mask(0), value: 255 } }, SIZE),
  ]);
  near(hiddenOutside(0, 0), [200, 200, 200, 255]);
  near(hiddenOutside(3, 3), [255, 0, 0, 255]);
});

test("mask density lifts the mask towards fully visible", () => {
  const rect: [number, number, number, number] = [0, 0, SIZE, SIZE];
  const out = render([
    background(),
    solidLayer(
      "Red",
      [255, 0, 0, 255],
      { mask: { rect, value: 0, defaultColor: 0, density: 0.5 } },
      SIZE,
    ),
  ]);
  // A fully hiding mask at density 0.5 shows the layer at half strength.
  near(out(3, 3), [228, 100, 100, 255]);
});

test("mask feather softens the mask edge", () => {
  const out = render([
    background(),
    solidLayer(
      "Red",
      [255, 0, 0, 255],
      { mask: { rect: [2, 2, 6, 6], value: 255, defaultColor: 0, feather: 2 } },
      SIZE,
    ),
  ]);
  const edge = out(2, 3)[1]!;
  // Green goes from 200 (layer hidden) to 0 (layer visible). A hard edge would give 0 here.
  assert.ok(edge > 0 && edge < 200, `edge green ${edge}`);
  assert.ok(out(1, 3)[1]! > edge, "the fade reaches outside the mask rectangle");
});

test("fill opacity fades the layer like opacity when there are no layer effects", () => {
  const fill = render([
    background(),
    solidLayer("Red", [255, 0, 0, 255], { fillOpacity: 0.5 }, SIZE),
  ]);
  near(fill(0, 0), [228, 100, 100, 255]);
});

test("blendClippedElements decides whether clipped layers use the base blend mode", () => {
  const stack = (blendClippedElements: boolean) =>
    render([
      background(),
      solidLayer(
        "Base",
        [100, 100, 100, 255],
        { blendMode: "multiply", blendClippedElements },
        SIZE,
      ),
      solidLayer("Paint", [255, 0, 0, 255], { clipping: true }, SIZE),
    ]);
  // Clipped layers blend into the base first, then the stack multiplies onto the canvas.
  near(stack(true)(0, 0), [200, 0, 0, 255]);
  // Otherwise the clipped layer keeps its own normal mode and covers the multiplied base.
  near(stack(false)(0, 0), [255, 0, 0, 255]);
});

test("a hidden base hides its clipped layers, a hidden clipped layer is skipped", () => {
  const hiddenBase = render([
    background(),
    { ...solidLayer("Base", [0, 0, 255, 255], {}, SIZE), hidden: true },
    solidLayer("Paint", [255, 0, 0, 255], { clipping: true }, SIZE),
  ]);
  near(hiddenBase(0, 0), [200, 200, 200, 255]);

  const hiddenPaint = render([
    background(),
    solidLayer("Base", [0, 0, 255, 255], {}, SIZE),
    { ...solidLayer("Paint", [255, 0, 0, 255], { clipping: true }, SIZE), hidden: true },
  ]);
  near(hiddenPaint(0, 0), [0, 0, 255, 255]);
});

test("rows on both sides of a band boundary compose the same", () => {
  const size = 300;
  const layers = [
    solidLayer("Background", [200, 200, 200, 255], {}, size),
    solidLayer("Red", [255, 0, 0, 255], { rect: [0, 254, size, 258] }, size),
  ];
  const raster = renderDocument(fixtureDocument(layers, size));
  const at = (y: number) => [...raster.data.subarray(y * size * 4, y * size * 4 + 4)];
  near(at(253), [200, 200, 200, 255]);
  near(at(255), [255, 0, 0, 255]);
  near(at(256), [255, 0, 0, 255]);
  near(at(257), [255, 0, 0, 255]);
  near(at(258), [200, 200, 200, 255]);
});

test("rows limit the bands that are composed", () => {
  const doc = fixtureDocument([solidLayer("Red", [255, 0, 0, 255], {}, 300)], 300);
  const rows = renderDocument(doc, { rows: [260, 300] });
  const full = renderDocument(doc);
  const at = (raster: typeof rows, y: number) => [
    ...raster.data.subarray(y * 300 * 4, y * 300 * 4 + 4),
  ];
  assert.deepEqual(at(rows, 5), [0, 0, 0, 0]);
  assert.deepEqual(at(rows, 280), at(full, 280));
  assert.deepEqual(at(full, 280), [255, 0, 0, 255]);
});
