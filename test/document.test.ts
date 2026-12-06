import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Layer } from "ag-psd";
import { Document } from "../src/document.ts";
import { embroider } from "../src/raster/embroidery.ts";
import { parsePlacedSource } from "../src/placement.ts";
import { SelectorError, resolveSelector } from "../src/psd/selector.ts";
import { decodedImage } from "../src/psd/pixels.ts";
import {
  fillLayer,
  guid,
  linkedFile,
  pixel,
  rasterFrom,
  solidLayer,
  stepLayer,
  texturedLayer,
  writeFixture,
} from "./fixtures/synthetic.ts";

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

  const doc = await openOver(layers());
  const ids = Object.fromEntries(doc.report().layers.map((l) => [l.name, l.id]));
  assert.deepEqual(doc.hideCovers(), [ids["Delete this layer"], ids["Second cover"]]);
  assert.deepEqual(doc.hideCovers(), []);
  const report = doc.report();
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

/** A smart object whose content is `width` x `height`, placed on the rectangle `rect`. */
function sized(rect: [number, number, number, number], width: number, height: number): Layer {
  const layer = placed("Logo", guid(1), rect);
  return { ...layer, placedLayer: { ...layer.placedLayer!, width, height } };
}

const drawnSize = (doc: Document) => {
  const raster = decodedImage(doc.psd, guid(1))!;
  return [raster.width, raster.height];
};

test("an SVG placed larger than its content is drawn finer, in the content aspect", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20"><rect width="30" height="20" fill="#0000ff"/></svg>`;
  // 30x20 content on a 60x40 placement: 2 texels per pixel is 4 times the content.
  const doc = await openOver([sized([4, 4, 64, 44], 30, 20)]);
  await doc.replaceSmartObject("Logo", svg);
  assert.deepEqual(drawnSize(doc), [120, 80]);
  // A reduced content is read from its mip pyramid: drawing it finer would not sharpen it.
  const small = await openOver([sized([4, 4, 54, 61], 106, 119)]);
  await small.replaceSmartObject("Logo", svg);
  assert.deepEqual(drawnSize(small), [106, 119]);
});

test("a PNG is drawn at the size of its content, however large its placement", async () => {
  const png = await sharp({
    create: { width: 300, height: 200, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 1 } },
  })
    .png()
    .toBuffer();
  const doc = await openOver([sized([4, 4, 64, 44], 30, 20)]);
  await doc.replaceSmartObject("Logo", new Uint8Array(png));
  assert.deepEqual(drawnSize(doc), [30, 20]);
});

test("a drawn SVG stops at 4096 pixels per side", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"/>`;
  const doc = await openOver([placed("Logo", guid(1), [0, 0, 2400, 2400])]);
  await doc.replaceSmartObject("Logo", svg);
  assert.deepEqual(drawnSize(doc), [4080, 4080]);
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
  const path = join(await mkdtemp(join(tmpdir(), "psd-compose-")), "out.jpg");
  await doc.export(path, { format: "jpeg", width: 32 });
  const bytes = await readFile(path);
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xd8]);
  const metadata = await sharp(bytes).metadata();
  assert.equal(metadata.width, 32);
  assert.equal(metadata.chromaSubsampling, "4:4:4");
});

/** A wrapper SVG in `wrap/` whose relative hrefs reach logos in the sibling folder `logos/`. */
async function writeWrapper(body: string): Promise<{ dir: string; wrapper: string }> {
  const dir = await mkdtemp(join(tmpdir(), "psd-compose-"));
  await mkdir(join(dir, "wrap"));
  await mkdir(join(dir, "logos"));
  await writeFile(
    join(dir, "logos", "logo.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#ff0000"/></svg>`,
  );
  await sharp({ create: { width: 8, height: 8, channels: 3, background: "#00ff00" } })
    .png()
    .toFile(join(dir, "logos", "mark.png"));
  const wrapper = join(dir, "wrap", "wrapper.svg");
  await writeFile(
    wrapper,
    `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40">${body}</svg>`,
  );
  return { dir, wrapper };
}

test("a wrapper SVG places logos from relative hrefs, resolved from its own folder", async () => {
  const { wrapper } = await writeWrapper(
    `<rect width="40" height="40" fill="#0000ff"/>
     <image href="../logos/logo.svg" x="10" y="10" width="20" height="20"/>
     <image href="../logos/mark.png" x="30" y="0" width="10" height="10"/>`,
  );
  const doc = await openOver([placed("Logo", guid(1), [4, 4, 44, 44])]);
  await doc.replaceSmartObject("Logo", wrapper, { fit: "stretch" });
  const raster = doc.render();
  assert.deepEqual(pixel(raster, 24, 24), [255, 0, 0, 255]);
  assert.deepEqual(pixel(raster, 40, 8), [0, 255, 0, 255]);
  assert.deepEqual(pixel(raster, 6, 6), [0, 0, 255, 255]);
  assert.equal(doc.report().warnings.filter((w) => w.code === "source").length, 0);
});

test("absolute paths and data URIs in a wrapper keep working", async () => {
  const { dir, wrapper } = await writeWrapper("");
  const data = `data:image/svg+xml;base64,${Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="#ff00ff"/></svg>`,
  ).toString("base64")}`;
  await writeFile(
    wrapper,
    `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40">
       <image href="${join(dir, "logos", "logo.svg")}" width="20" height="20"/>
       <image href="${data}" x="20" y="20" width="20" height="20"/>
     </svg>`,
  );
  const doc = await openOver([placed("Logo", guid(1), [4, 4, 44, 44])]);
  await doc.replaceSmartObject("Logo", wrapper);
  const raster = doc.render();
  assert.deepEqual(pixel(raster, 10, 10), [255, 0, 0, 255]);
  assert.deepEqual(pixel(raster, 34, 34), [255, 0, 255, 255]);
  assert.equal(doc.report().warnings.filter((w) => w.code === "source").length, 0);
});

test("a wrapper href that cannot be found is a source warning naming it", async () => {
  const { wrapper } = await writeWrapper(
    `<image href="../logos/missing.svg" width="20" height="20"/>
     <image href="../logos/logo.svg" x="20" y="20" width="20" height="20"/>`,
  );
  const doc = await openOver([placed("Logo", guid(1), [4, 4, 44, 44])]);
  await doc.replaceSmartObject("Logo", wrapper);
  const warnings = doc.report().warnings.filter((w) => w.code === "source");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!.message, /SVG image not found.*missing\.svg/);
  assert.deepEqual(pixel(doc.render(), 34, 34), [255, 0, 0, 255]);
});

test("an export never overwrites a PSD", async () => {
  const doc = await openOver([placed("Logo", guid(1), [4, 4, 44, 44])]);
  const path = join(await mkdtemp(join(tmpdir(), "psd-compose-")), "mockup.psd");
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
  assert.throws(() => doc.setFillColor("Tint", "red"), /takes a #rrggbb color/);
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

/** `#rrggbb` as numbers. */
function channels(hex: string | undefined): number[] {
  assert.match(hex ?? "", /^#[0-9a-f]{6}$/);
  return [1, 3, 5].map((i) => parseInt(hex!.slice(i, i + 2), 16));
}

function assertWithin(actual: number[], expected: number[], tolerance: number) {
  assert.ok(
    actual.every((v, i) => Math.abs(v - expected[i]!) <= tolerance),
    `${actual} is not within ${tolerance} of ${expected}`,
  );
}

test("matchColor makes a linear burn layer clipped on a textured base compose to the target", async () => {
  const doc = await Document.open(
    await writeFixture([
      texturedLayer("Shirt"),
      { ...placed("Design", guid(1), [8, 8, 56, 56]), blendMode: "linear burn", clipping: true },
    ]),
  );
  const target = "#645a50";
  await doc.replace("Design", target);
  const naive = channels(doc.report().smartObjects[0]?.composedAverageColor);
  assert.ok(
    naive.some((v, i) => Math.abs(v - channels(target)[i]!) > 20),
    `${naive}`,
  );

  const matched = await doc.matchColor("Design", target);
  const report = doc.report();
  assertWithin(channels(matched?.composed), channels(target), 1);
  assertWithin(channels(report.smartObjects[0]?.composedAverageColor), channels(target), 1);
  assert.notEqual(matched?.source, target);
  assert.deepEqual(
    report.replacements.map((r) => r.matched),
    [matched],
  );
  assert.deepEqual(
    report.warnings.filter((w) => w.code === "match-color"),
    [],
  );
});

test("matchColor reaches the target of a multiply fill layer under a mask", async () => {
  const doc = await Document.open(
    await writeFixture([
      texturedLayer("Base"),
      fillLayer("Tint", [255, 255, 255], {
        blendMode: "multiply",
        mask: { rect: [0, 0, 32, 64], value: 255, defaultColor: 0 },
      }),
    ]),
  );
  const matched = await doc.matchColor("Tint", "#706050");
  assertWithin(channels(doc.report().fills[0]?.composedAverageColor), [0x70, 0x60, 0x50], 1);
  assertWithin(channels(matched?.composed), [0x70, 0x60, 0x50], 1);
  assert.equal(doc.report().replacements.length, 1);
});

test("matchColor ignores the pixels an opaque layer above hides", async () => {
  const doc = await Document.open(
    await writeFixture([
      texturedLayer("Base"),
      fillLayer("Tint", [255, 255, 255], { blendMode: "multiply" }),
      solidLayer("Cover", [255, 0, 0, 255], { rect: [32, 0, 64, 64] }),
    ]),
  );
  const target = "#806040";
  await doc.replace("Tint", target);
  // The coverage mean takes in the opaque red half: it is far from the target.
  assert.ok(
    channels(doc.report().fills[0]?.composedAverageColor).some(
      (v, i) => Math.abs(v - channels(target)[i]!) > 20,
    ),
  );
  const matched = await doc.matchColor("Tint", target);
  assertWithin(channels(matched?.composed), channels(target), 1);
  // The visible half, the left one, is what composes to the target.
  const left = doc.render();
  const mean = [0, 1, 2].map((c) => {
    let sum = 0;
    for (let y = 0; y < 64; y++) for (let x = 0; x < 32; x++) sum += pixel(left, x, y)[c]!;
    return sum / (32 * 64);
  });
  assertWithin(mean, channels(target), 1);
});

test("matchColor keeps the closest color and warns when the target is out of reach", async () => {
  const doc = await Document.open(
    await writeFixture([
      texturedLayer("Base"),
      fillLayer("Tint", [10, 10, 10], { blendMode: "multiply" }),
    ]),
  );
  const matched = await doc.matchColor("Tint", "#ffffff");
  assert.equal(matched?.source, "#ffffff");
  const [warning] = doc.report().warnings.filter((w) => w.code === "match-color");
  assert.equal(warning?.level, "notice");
  assert.match(warning?.message ?? "", /target #ffffff, composed #[0-9a-f]{6} from source #ffffff/);
  assert.notEqual(matched?.composed, "#ffffff");
  // Matching again does not stack the warnings.
  await doc.matchColor("Tint", "#ffffff");
  assert.equal(doc.report().warnings.filter((w) => w.code === "match-color").length, 1);
});

test("matchColor on a layer that shows nowhere warns and returns nothing", async () => {
  const doc = await Document.open(
    await writeFixture([
      texturedLayer("Base"),
      { ...fillLayer("Tint", [10, 10, 10]), hidden: true },
    ]),
  );
  assert.equal(await doc.matchColor("Tint", "#808080"), undefined);
  assert.match(
    doc.report().warnings.find((w) => w.code === "match-color")?.message ?? "",
    /shows nowhere/,
  );
  await assert.rejects(doc.matchColor("Tint", "808080"), /looks like a color: write "#808080"/);
});

const RED_RECT = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="#ff0000"/></svg>`;

async function writeLogo(name: string, text: string | Buffer): Promise<string> {
  const path = join(await mkdtemp(join(tmpdir(), "psd-compose-")), name);
  await writeFile(path, text);
  return path;
}

test("a placement draws the logo at its center and width, height from its ratio", async () => {
  const doc = await openOver([placed("Logo", guid(1), [4, 4, 44, 44])]);
  // Content 40x40 at document (4, 4): the logo is 20x10 at content x 0..20, y 25..35.
  await doc.replaceSmartObject("Logo", await writeLogo("logo.svg", RED_RECT), {
    placement: { x: 0.25, y: 0.75, width: 0.5 },
  });
  const raster = doc.render();
  assert.deepEqual(pixel(raster, 5, 30), [255, 0, 0, 255]);
  assert.deepEqual(pixel(raster, 22, 37), [255, 0, 0, 255]);
  assert.deepEqual(pixel(raster, 5, 27), WHITE);
  assert.deepEqual(pixel(raster, 5, 39), WHITE);
  assert.deepEqual(pixel(raster, 26, 33), WHITE);
});

test("a placement reads the size of a PNG, and bg fills the whole content under the logo", async () => {
  const png = await sharp({ create: { width: 8, height: 4, channels: 3, background: "#00ff00" } })
    .png()
    .toBuffer();
  const doc = await openOver([placed("Logo", guid(1), [4, 4, 44, 44])]);
  await doc.replaceSmartObject("Logo", await writeLogo("mark.png", png), {
    placement: { x: 0.5, y: 0.5, width: 0.5, background: "#0000ff" },
  });
  const raster = doc.render();
  assert.deepEqual(pixel(raster, 24, 24), [0, 255, 0, 255]);
  assert.deepEqual(pixel(raster, 24, 17), [0, 0, 255, 255]);
  assert.deepEqual(pixel(raster, 5, 5), [0, 0, 255, 255]);
  assert.deepEqual(pixel(raster, 42, 42), [0, 0, 255, 255]);
});

test("a placement with a color, on a fill layer or out of range is an error", async () => {
  const doc = await openOver([placed("Logo", guid(1), [4, 4, 44, 44])]);
  const placement = { x: 0.5, y: 0.5, width: 0.5 };
  await assert.rejects(
    doc.replaceSmartObject("Logo", "#ff0000", { placement }),
    /needs an SVG, PNG or JPEG image, not a color/,
  );
  const logo = await writeLogo("logo.svg", RED_RECT);
  await assert.rejects(
    doc.replaceSmartObject("Logo", logo, { placement: { ...placement, width: 0 } }),
    /Invalid placement/,
  );
  const fill = await openOver([fillLayer("Tint", [16, 32, 48])]);
  await assert.rejects(
    fill.replace("Tint", "#ff0000", { placement }),
    /Cannot place a logo on fill layer "Tint"/,
  );
});

test("a placement suffix is read after the last @ only when it is complete", () => {
  assert.deepEqual(parsePlacedSource("logo.svg@0.64,0.27,w=0.12"), {
    source: "logo.svg",
    placement: { x: 0.64, y: 0.27, width: 0.12 },
  });
  assert.deepEqual(parsePlacedSource("a@b/m.svg@-0.1, .5,bg=#FBF5EA,w=1"), {
    source: "a@b/m.svg",
    placement: { x: -0.1, y: 0.5, width: 1, background: "#fbf5ea" },
  });
  for (const path of ["me@home/logo.svg", "logo@2x.png", "<svg>@x</svg>", "logo.svg@"]) {
    assert.deepEqual(parsePlacedSource(path), { source: path });
  }
  for (const bad of [
    "logo.svg@0.5,0.5",
    "logo.svg@0.5,w=0.1",
    "logo.svg@0.5,0.5,w=0",
    "logo.svg@0.5,0.5,w=0.1,w=0.2",
    "logo.svg@0.5,0.5,w=0.1,bg=red",
    "logo.svg@0.5,0.5,width=0.1",
  ]) {
    assert.throws(() => parsePlacedSource(bad), /Expected "<source>@<x>,<y>,w=<width>/, bad);
  }
});

const RED = [255, 0, 0, 255];

test("displace moves a smart object by the luminance of a layer, around its mean under it", async () => {
  // Under the logo (x 4..44) the mean is 130: gray 200 is +70 and gray 100 is -30. A scale of
  // 10 reads the content 7 px to the right on the right half and 3 px to the left on the left half.
  const doc = await openOver([stepLayer("Map", 32), placed("Logo", guid(1), [4, 4, 44, 44])]);
  await doc.replaceSmartObject("Logo", "#ff0000");
  doc.displace("Logo", "Map", { scale: 10, blur: 0 });
  const raster = doc.render();
  assert.deepEqual(pixel(raster, 36, 24), RED);
  assert.notDeepEqual(pixel(raster, 37, 24), RED);
  assert.notDeepEqual(pixel(raster, 6, 24), RED);
  assert.deepEqual(pixel(raster, 7, 24), RED);
});

test("displace reads a hidden layer, which stays hidden", async () => {
  const doc = await openOver([
    stepLayer("Map", 32, { hidden: true }),
    placed("Logo", guid(1), [4, 4, 44, 44]),
  ]);
  await doc.replaceSmartObject("Logo", "#ff0000");
  doc.displace("Logo", "Map", { scale: 10, blur: 0 });
  const raster = doc.render();
  assert.deepEqual(pixel(raster, 36, 24), RED);
  assert.notDeepEqual(pixel(raster, 37, 24), RED);
  assert.deepEqual(pixel(raster, 50, 24), WHITE);
});

test("displace reads the layer without its effects", async () => {
  const render = async (effects: Layer["effects"]) => {
    const map = { ...stepLayer("Map", 32, { hidden: true }), effects };
    const doc = await openOver([map, placed("Logo", guid(1), [4, 4, 44, 44])]);
    await doc.replaceSmartObject("Logo", "#ff0000");
    doc.displace("Logo", "Map", { scale: 10, blur: 0 });
    return doc.render().data;
  };
  const bevel = await render({
    bevel: { enabled: true, style: "inner bevel", size: { units: "Pixels", value: 8 } },
  });
  assert.deepEqual(bevel, await render(undefined));
});

test("a uniform layer displaces nothing, and a replacement keeps the displacement", async () => {
  const flat = await openOver([
    solidLayer("Map", [90, 140, 200, 255]),
    placed("Logo", guid(1), [4, 4, 44, 44]),
  ]);
  await flat.replaceSmartObject("Logo", "#ff0000");
  const before = flat.render().data.slice();
  flat.displace("Logo", "Map");
  assert.deepEqual(flat.render().data, before);

  const doc = await openOver([stepLayer("Map", 32), placed("Logo", guid(1), [4, 4, 44, 44])]);
  doc.displace("Logo", "Map", { scale: 10, blur: 0 });
  await doc.replaceSmartObject("Logo", "#ff0000");
  assert.notDeepEqual(pixel(doc.render(), 37, 24), RED);
  assert.deepEqual(pixel(doc.render(), 36, 24), RED);
});

test("a second displace on the same layer is measured as a first one", async () => {
  const render = async (first?: string) => {
    const doc = await openOver([
      stepLayer("A", 32, { hidden: true }),
      stepLayer("B", 20, { hidden: true }),
      placed("Logo", guid(1), [4, 4, 44, 44]),
    ]);
    await doc.replaceSmartObject("Logo", "#ff0000");
    if (first) doc.displace("Logo", first, { scale: 100, blur: 0 });
    doc.displace("Logo", "B", { scale: 100, blur: 0 });
    return doc.render().data;
  };
  assert.deepEqual(await render("A"), await render());
});

test("a displace that fails keeps the one before it", async () => {
  const doc = await openOver([
    stepLayer("Map", 32, { hidden: true }),
    stepLayer("Far", 32, { hidden: true, rect: [50, 50, 60, 60] }),
    placed("Logo", guid(1), [4, 4, 44, 44]),
  ]);
  await doc.replaceSmartObject("Logo", "#ff0000");
  doc.displace("Logo", "Map", { scale: 10, blur: 0 });
  const before = doc.render().data.slice();
  assert.throws(() => doc.displace("Logo", "Far"), /does not cover the smart object/);
  assert.deepEqual(doc.render().data, before);
});

test("displace refuses a target that is not a smart object and a layer that does not cover it", async () => {
  const doc = await openOver([
    stepLayer("Map", 32, { rect: [50, 50, 60, 60] }),
    placed("Logo", guid(1), [4, 4, 44, 44]),
  ]);
  assert.throws(() => doc.displace("Map", "Background"), /No smart object matches "Map"/);
  assert.throws(() => doc.displace("Logo", "Nope"), /No layer matches "Nope"/);
  assert.throws(() => doc.displace("Logo", "Map"), /does not cover the smart object/);
});

test("displace is refused when stored pixels are drawn", async () => {
  const path = await writeFixture([
    solidLayer("Background", WHITE),
    placed("Logo", guid(1), [4, 4, 44, 44]),
  ]);
  const doc = await Document.open(path, { storedPixels: true });
  assert.throws(() => doc.displace("Logo", "Background"), /stored pixels/);
});

/** A document whose smart object `Logo` (content 40x40) is placed in `rect` and filled with red. */
async function redLogo(rect: [number, number, number, number]): Promise<Document> {
  const doc = await openOver([placed("Logo", guid(1), rect)]);
  await doc.replaceSmartObject("Logo", "#ff0000");
  return doc;
}

test("embroider scales the thread from document pixels to content pixels by the size of the placement", async () => {
  // The content is 40x40 and shown in 20x20: a thread of 2 document pixels is 4 content pixels.
  const doc = await redLogo([4, 4, 24, 24]);
  doc.embroider("Logo", { thread: 2, angle: 30 });
  const red = rasterFrom(40, 40, () => [255, 0, 0, 255]);
  assert.deepEqual(decodedImage(doc.psd, guid(1)), embroider(red, { thread: 4, angle: 30 }));
});

test("embroider warns when a thread is under two content pixels", async () => {
  const doc = await redLogo([4, 4, 24, 24]);
  const thin = () => doc.psd.warnings.filter((w) => w.message.includes("embroidery thread"));
  doc.embroider("Logo", { thread: 2 });
  assert.equal(thin().length, 0);
  doc.embroider("Logo", { thread: 0.5 });
  doc.embroider("Logo", { thread: 0.5 });
  assert.equal(thin().length, 1);
  assert.match(thin()[0]!.message, /approximate: embroidery thread/);
  doc.embroider("Logo", { thread: 2 });
  assert.equal(thin().length, 0);
});

test("embroider keeps the shape the placement draws, and a later replacement starts again", async () => {
  const doc = await redLogo([4, 4, 44, 44]);
  const flat = doc.render().data.slice();
  doc.embroider("Logo");
  assert.notDeepEqual(doc.render().data, flat);
  assert.deepEqual(pixel(doc.render(), 60, 60), WHITE);
  await doc.replaceSmartObject("Logo", "#ff0000");
  assert.deepEqual(doc.render().data, flat);
});

test("embroider reads the content of an embedded PSD", async () => {
  const inner = await writeFixture([solidLayer("Inner", [200, 100, 50, 255])]);
  const path = await writeFixture(
    [placed("Outer", guid(2), [4, 4, 44, 44])],
    [{ ...linkedFile(guid(2), "inner.psd"), type: "psd", data: await readFile(inner) }],
  );
  const doc = await Document.open(path);
  doc.embroider("Outer", { thread: 1 });
  const stitched = decodedImage(doc.psd, guid(2))!;
  assert.deepEqual([stitched.width, stitched.height], [64, 64]);
  assert.equal(pixel(stitched, 32, 32)[3], 255);
});

test("embroider refuses a layer that is not a smart object, a bad option and stored pixels", async () => {
  const doc = await openOver([placed("Logo", guid(1), [4, 4, 44, 44])]);
  assert.throws(() => doc.embroider("Background"), /No smart object matches "Background"/);
  assert.throws(() => doc.embroider("Logo", { thread: 0 }), /thread must be a number above 0/);
  const path = await writeFixture([
    solidLayer("Background", WHITE),
    placed("Logo", guid(1), [4, 4, 44, 44]),
  ]);
  const stored = await Document.open(path, { storedPixels: true });
  assert.throws(() => stored.embroider("Logo"), /stored pixels/);
});

test("embroider scales the thread by the first layer of a source, not the last", async () => {
  const doc = await openOver([
    placed("Logo", guid(1), [4, 4, 44, 44]),
    placed("Logo", guid(1), [48, 4, 58, 14]),
  ]);
  await doc.replaceSmartObject("Logo", "#ff0000");
  const [first] = resolveSelector(doc.psd, "Logo");
  const side = first!.smartObject!.quad[1][0] - first!.smartObject!.quad[0][0];
  doc.embroider("Logo", { thread: 2, angle: 30 });
  const red = rasterFrom(40, 40, () => [255, 0, 0, 255]);
  const expected = embroider(red, { thread: 2 * (40 / side), angle: 30 });
  assert.deepEqual(decodedImage(doc.psd, guid(1)), expected);
});

test("matchColor keeps the embroidery of the layer it matches", async () => {
  const doc = await redLogo([4, 4, 24, 24]);
  doc.embroider("Logo", { thread: 2, angle: 30 });
  await doc.matchColor("Logo", "#aa2222");
  const image = decodedImage(doc.psd, guid(1))!;
  const flat = rasterFrom(40, 40, () => [image.data[0]!, image.data[1]!, image.data[2]!, 255]);
  assert.notDeepEqual(image.data, flat.data);
  assert.equal(image.data.length, 40 * 40 * 4);
});
