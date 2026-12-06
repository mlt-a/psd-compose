import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Layer } from "ag-psd";
import { Document } from "../src/document.ts";
import { SelectorError } from "../src/psd/selector.ts";
import type { Raster } from "../src/raster/buffer.ts";
import { fillLayer, guid, solidLayer, writeFixture } from "./fixtures/synthetic.ts";

const WHITE: [number, number, number, number] = [255, 255, 255, 255];

/** A smart object whose content is 40x40 and whose placement is the rectangle `rect`. */
function placed(
  name: string,
  sourceId: string,
  rect: [number, number, number, number],
  warpStyle: "none" | "arc" = "none",
): Layer {
  const [left, top, right, bottom] = rect;
  return {
    ...solidLayer(name, [10, 20, 30, 255], { rect }),
    placedLayer: {
      id: sourceId,
      placed: guid(Math.floor(Math.random() * 1e9)),
      type: "raster",
      transform: [left, top, right, top, right, bottom, left, bottom],
      width: 40,
      height: 40,
      warp: { style: warpStyle },
    },
  };
}

function pixel(raster: Raster, x: number, y: number): number[] {
  const i = (y * raster.width + x) * 4;
  return [...raster.data.subarray(i, i + 4)];
}

// ag-psd lists layers bottom to top: the background comes first.
async function openOver(layers: Layer[]): Promise<Document> {
  return Document.open(await writeFixture([solidLayer("Background", WHITE), ...layers]));
}

test("a solid color replaces the targeted smart object and no other", async () => {
  const doc = await openOver([
    placed("Logo", guid(1), [4, 4, 44, 44]),
    placed("Other", guid(2), [48, 4, 52, 8]),
  ]);
  await doc.replaceSmartObject("Logo", "#ff0000");
  const raster = doc.render();
  assert.deepEqual(pixel(raster, 24, 24), [255, 0, 0, 255]);
  assert.deepEqual(pixel(raster, 50, 6), [10, 20, 30, 255]);
  assert.deepEqual(pixel(raster, 60, 60), WHITE);
});

test("an ambiguous selector fails and lists the candidates", async () => {
  const doc = await openOver([
    placed("Logo", guid(1), [0, 0, 20, 20]),
    placed("Logo", guid(2), [30, 30, 50, 50]),
  ]);
  assert.throws(
    () => doc.setVisible("Logo", false),
    (error: Error) => {
      assert.ok(error instanceof SelectorError);
      assert.match(error.message, /"Logo#1".*"Logo#2"/);
      return true;
    },
  );
});

const hidden = (layer: Layer): Layer => ({ ...layer, hidden: true });
const selectors = (result: { affectedLayers: { selector: string }[] }) =>
  result.affectedLayers.map((l) => l.selector).toSorted();

test("a bare name replaces the visible smart object and leaves the hidden one", async () => {
  const doc = await openOver([
    hidden(placed("Design", guid(1), [0, 0, 20, 20])),
    placed("Design", guid(2), [30, 30, 50, 50]),
  ]);
  const result = await doc.replaceSmartObject("Design", "#ff0000");
  // Panel order: the layer written last is Design#1.
  assert.deepEqual(selectors(result), ["Design#1"]);
  doc.setVisible("Design#2", true);
  const raster = doc.render();
  assert.deepEqual(pixel(raster, 40, 40), [255, 0, 0, 255]);
  assert.deepEqual(pixel(raster, 10, 10), [10, 20, 30, 255]);
});

test("a bare name replaces every visible smart object, with one replacement entry", async () => {
  const doc = await openOver([
    placed("Screen", guid(1), [0, 0, 20, 20]),
    placed("Screen", guid(2), [30, 30, 50, 50]),
    placed("Other", guid(2), [0, 40, 10, 50]),
  ]);
  const result = await doc.replaceSmartObject("Screen", "#00ff00");
  assert.deepEqual(selectors(result), ["Other", "Screen#1", "Screen#2"]);
  assert.equal(doc.report().replacements.length, 1);
  const raster = doc.render();
  for (const [x, y] of [
    [10, 10],
    [40, 40],
    [5, 45],
  ]) {
    assert.deepEqual(pixel(raster, x!, y!), [0, 255, 0, 255]);
  }
});

test("a bare name shared by smart objects that are all hidden is ambiguous", async () => {
  const doc = await openOver([
    hidden(placed("Design", guid(1), [0, 0, 20, 20])),
    hidden(placed("Design", guid(2), [30, 30, 50, 50])),
  ]);
  await assert.rejects(
    doc.replaceSmartObject("Design", "#ff0000"),
    (error: Error) =>
      error instanceof SelectorError && /"Design#1".*"Design#2"/.test(error.message),
  );
});

test("name#n and id:n replace exactly one smart object", async () => {
  const doc = await openOver([
    placed("Screen", guid(1), [0, 0, 20, 20]),
    placed("Screen", guid(2), [30, 30, 50, 50]),
  ]);
  assert.deepEqual(selectors(await doc.replaceSmartObject("Screen#2", "#ff0000")), ["Screen#2"]);
  const id = doc.psd.layers.find((l) => l.selector === "Screen#1")!.id;
  assert.deepEqual(selectors(await doc.replaceSmartObject(`id:${id}`, "#ff0000")), ["Screen#1"]);
});

test("a smart object in a hidden group counts as hidden", async () => {
  const doc = await openOver([
    {
      name: "Group",
      hidden: true,
      children: [placed("Design", guid(1), [0, 0, 20, 20])],
    },
    placed("Design", guid(2), [30, 30, 50, 50]),
  ]);
  assert.deepEqual(selectors(await doc.replaceSmartObject("Design", "#ff0000")), ["Design#1"]);
  const inGroup = openOver([
    { name: "Group", hidden: true, children: [placed("Design", guid(1), [0, 0, 20, 20])] },
    hidden(placed("Design", guid(2), [30, 30, 50, 50])),
  ]);
  await assert.rejects((await inGroup).replaceSmartObject("Design", "#ff0000"), SelectorError);
});

test("an SVG without dimensions keeps its aspect ratio under contain", async () => {
  const doc = await openOver([placed("Logo", guid(1), [4, 4, 44, 44])]);
  // 20x10 by its drawing: drawn at 40x20, centered in the 40x40 content.
  const svg = `<svg xmlns="http://www.w3.org/2000/svg"><rect width="20" height="10" fill="#0000ff"/></svg>`;
  await doc.replaceSmartObject("Logo", svg);
  const raster = doc.render();
  assert.deepEqual(pixel(raster, 24, 24), [0, 0, 255, 255]);
  assert.deepEqual(pixel(raster, 6, 15), [0, 0, 255, 255]);
  assert.deepEqual(pixel(raster, 24, 8), WHITE);
  assert.deepEqual(pixel(raster, 24, 40), WHITE);
});

test("layers that share a source change together", async () => {
  const doc = await openOver([
    placed("A", guid(1), [0, 0, 20, 20]),
    placed("B", guid(1), [30, 30, 50, 50]),
  ]);
  const result = await doc.replaceSmartObject("A", "#00ff00");
  assert.deepEqual(result.affectedLayers.map((l) => l.selector).toSorted(), ["A", "B"]);
  const raster = doc.render();
  assert.deepEqual(pixel(raster, 10, 10), [0, 255, 0, 255]);
  assert.deepEqual(pixel(raster, 40, 40), [0, 255, 0, 255]);
});

test("a smart object that cannot be recomputed refuses the replacement with the reason", async () => {
  const doc = await openOver([placed("Cup", guid(1), [0, 0, 20, 20], "arc")]);
  await assert.rejects(doc.replaceSmartObject("Cup", "#ff0000"), /arc warp is not rendered/);
});

test("a layer is hidden with the id taken from the report alone", async () => {
  const doc = await openOver([solidLayer("Sticker", [255, 0, 0, 255], { rect: [0, 0, 20, 20] })]);
  const sticker = doc.report().layers.find((l) => l.name === "Sticker")!;
  assert.deepEqual(pixel(doc.render(), 5, 5), [255, 0, 0, 255]);
  doc.setVisible(`id:${sticker.id}`, false);
  assert.deepEqual(pixel(doc.render(), 5, 5), [255, 255, 255, 255]);
});

test("hiding a covering layer renders the mock-up and drops the warning", async () => {
  const doc = await openOver([
    placed("Logo", guid(1), [4, 4, 44, 44]),
    solidLayer("Delete this layer", [0, 255, 0, 255]),
  ]);
  assert.deepEqual(pixel(doc.render(), 24, 24), [0, 255, 0, 255]);
  const cover = doc.report().warnings.find((w) => w.code === "cover");
  assert.match(
    cover?.message ?? "",
    /covering layer on "Delete this layer" \(.*hide it with id:\d+\)/,
  );
  assert.equal(cover?.layerId, doc.report().layers[0]?.id);
  doc.setVisible("Delete this layer", false);
  assert.deepEqual(pixel(doc.render(), 24, 24), [10, 20, 30, 255]);
  assert.ok(!doc.report().warnings.some((w) => w.code === "cover"));
});

test("hideCovers hides each layer a cover warning names in turn, and nothing by default", async () => {
  const layers = () => [
    placed("Logo", guid(1), [4, 4, 44, 44]),
    solidLayer("Second cover", [0, 0, 255, 255]),
    solidLayer("Delete this layer", [0, 255, 0, 255]),
  ];
  const untouched = await openOver(layers());
  assert.deepEqual(pixel(untouched.render(), 24, 24), [0, 255, 0, 255]);
  assert.deepEqual(untouched.report().hiddenCovers, []);

  const doc = await openOver(layers());
  const ids = Object.fromEntries(doc.report().layers.map((l) => [l.name, l.id]));
  assert.deepEqual(doc.hideCovers(), [ids["Delete this layer"], ids["Second cover"]]);
  assert.deepEqual(doc.hideCovers(), []);
  const report = doc.report();
  assert.deepEqual(report.hiddenCovers, [ids["Delete this layer"], ids["Second cover"]]);
  assert.ok(!report.warnings.some((w) => w.code === "cover"));
  assert.deepEqual(
    report.layers.map((l) => [l.name, l.visible]),
    [
      ["Delete this layer", false],
      ["Second cover", false],
      ["Logo", true],
      ["Background", true],
    ],
  );
  assert.deepEqual(pixel(doc.render(), 24, 24), [10, 20, 30, 255]);
});

test("hideCovers leaves a covering smart object or fill layer for the replacement", async () => {
  const smart = await openOver([placed("Design", guid(1), [0, 0, 64, 64])]);
  assert.deepEqual(smart.hideCovers(), []);
  assert.ok(smart.report().warnings.some((w) => w.code === "cover"));

  const fill = await openOver([fillLayer("Paper", [200, 100, 50])]);
  assert.deepEqual(fill.hideCovers(), []);
  assert.ok(fill.report().layers[0]?.visible);
});

test("fit cover fills the content and crops, stretch distorts", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg"><rect width="20" height="10" fill="#0000ff"/></svg>`;
  const cover = await openOver([placed("Logo", guid(1), [4, 4, 44, 44])]);
  await cover.replaceSmartObject("Logo", svg, { fit: "cover" });
  assert.deepEqual(pixel(cover.render(), 24, 8), [0, 0, 255, 255]);
  const stretch = await openOver([placed("Logo", guid(1), [4, 4, 44, 44])]);
  await stretch.replaceSmartObject("Logo", svg, { fit: "stretch" });
  assert.deepEqual(pixel(stretch.render(), 6, 6), [0, 0, 255, 255]);
  assert.deepEqual(pixel(stretch.render(), 42, 42), [0, 0, 255, 255]);
});

test("a JPEG export is resized to the requested width", async () => {
  const doc = await openOver([placed("Logo", guid(1), [4, 4, 44, 44])]);
  const path = join(await mkdtemp(join(tmpdir(), "calque-")), "out.jpg");
  await doc.export(path, { format: "jpeg", width: 32 });
  const bytes = await readFile(path);
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xd8]);
  const { default: sharp } = await import("sharp");
  assert.equal((await sharp(bytes).metadata()).width, 32);
});

test("an export never overwrites a PSD", async () => {
  const doc = await openOver([placed("Logo", guid(1), [4, 4, 44, 44])]);
  const path = join(await mkdtemp(join(tmpdir(), "calque-")), "mockup.psd");
  await assert.rejects(doc.export(path), /refusing to write an image over a PSD/);
});

test("a replacement drops the source warnings of the previous one", async () => {
  const doc = await openOver([placed("Logo", guid(1), [4, 4, 44, 44])]);
  const text = `<svg xmlns="http://www.w3.org/2000/svg"><text>Hi</text></svg>`;
  await doc.replaceSmartObject("Logo", text);
  assert.equal(doc.report().warnings.filter((w) => w.code === "source").length, 1);
  await doc.replaceSmartObject("Logo", "#ff0000");
  assert.equal(doc.report().warnings.filter((w) => w.code === "source").length, 0);
});

test("a replacement is refused when stored pixels are drawn", async () => {
  const path = await writeFixture([
    solidLayer("Background", WHITE),
    placed("Logo", guid(1), [4, 4, 44, 44]),
  ]);
  const doc = await Document.open(path, { storedPixels: true });
  await assert.rejects(doc.replaceSmartObject("Logo", "#ff0000"), /stored pixels/);
});

test("a recolor draws the layer from the new color, not from its stored pixels", async () => {
  // The stored pixels are green and cover the left half only: the recolor must ignore both.
  const doc = await openOver([
    fillLayer("Tint", [255, 0, 0], { stored: [0, 255, 0, 255], rect: [0, 0, 32, 64] }),
  ]);
  assert.deepEqual(pixel(doc.render(), 10, 10), [0, 255, 0, 255]);
  const replacement = doc.setFillColor("Tint", "#0000FF");
  assert.deepEqual(pixel(doc.render(), 10, 10), [0, 0, 255, 255]);
  assert.deepEqual(pixel(doc.render(), 50, 10), [0, 0, 255, 255]);
  const report = doc.report();
  assert.deepEqual(report.fills[0]?.color, "#0000ff");
  assert.deepEqual(report.replacements, [replacement]);
  assert.equal(replacement.selector, "Tint");
  assert.equal(replacement.affectedLayers[0]?.selector, `id:${replacement.affectedLayers[0]?.id}`);
});

test("a recolor keeps the mask, the fill opacity and the blend mode", async () => {
  const doc = await openOver([
    fillLayer("Tint", [255, 0, 0], {
      fillOpacity: 0.5,
      mask: { rect: [0, 0, 32, 64], value: 255, defaultColor: 0 },
    }),
  ]);
  doc.setFillColor("id:" + doc.report().fills[0]!.id, "#0000ff");
  // Half blue over white inside the mask, white outside it.
  assert.deepEqual(pixel(doc.render(), 10, 10), [127, 127, 255, 255]);
  assert.deepEqual(pixel(doc.render(), 50, 10), WHITE);
});

test("a recolor is refused on a gradient fill, a bad color or a layer that is not a fill", async () => {
  const gradient = {
    ...solidLayer("Ramp", [10, 10, 10, 255]),
    vectorFill: {
      type: "solid" as const,
      name: "Ramp",
      colorStops: [],
      opacityStops: [],
      angle: 0,
      style: "linear" as const,
    },
  };
  const doc = await openOver([gradient as Layer, fillLayer("Tint", [255, 0, 0])]);
  assert.throws(() => doc.setFillColor("Ramp", "#00ff00"), /only solid colors/);
  assert.throws(() => doc.setFillColor("Tint", "red"), /not a #rrggbb color/);
  assert.throws(() => doc.setFillColor("Background", "#00ff00"), SelectorError);
  assert.deepEqual(doc.report().replacements, []);
});

test("a recolor is refused when stored pixels are drawn", async () => {
  const path = await writeFixture([
    solidLayer("Background", WHITE),
    fillLayer("Tint", [255, 0, 0]),
  ]);
  const doc = await Document.open(path, { storedPixels: true });
  assert.throws(() => doc.setFillColor("Tint", "#00ff00"), /stored pixels/);
});
