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
