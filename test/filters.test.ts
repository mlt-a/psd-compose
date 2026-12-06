import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { Filter, Layer as AgLayer } from "ag-psd";
import sharp from "sharp";
import { gaussianBlur } from "../src/raster/blur.ts";
import { renderDocument } from "../src/composite/compose.ts";
import { readPsdFile } from "../src/psd/read.ts";
import { unrenderable } from "../src/smart-object/render.ts";
import { notchTriangles, perspectiveWarp } from "../src/smart-object/filters.ts";
import type { PerspectiveWarp } from "../src/smart-object/filters.ts";
import { smartObjectLayer, writeFixture } from "./fixtures/synthetic.ts";

/** An impulse of premultiplied white at the center of a `size` by `size` image. */
function impulse(size: number): Float32Array {
  const data = new Float32Array(size * size * 4);
  const o = ((size >> 1) * size + (size >> 1)) * 4;
  data.fill(1, o, o + 4);
  return data;
}

test("a blur of radius 0 changes nothing, and any other blur keeps the energy", () => {
  const same = impulse(41);
  gaussianBlur(same, 41, 41, 0);
  assert.deepEqual(same, impulse(41));

  const sigma = 4;
  const data = impulse(81);
  gaussianBlur(data, 81, 81, sigma);
  let sum = 0;
  let variance = 0;
  for (let y = 0; y < 81; y++) {
    for (let x = 0; x < 81; x++) {
      const alpha = data[(y * 81 + x) * 4 + 3]!;
      sum += alpha;
      variance += alpha * (x - 40) ** 2;
    }
  }
  assert.ok(Math.abs(sum - 1) < 1e-4, `energy ${sum}`);
  // Across one axis, the spread of the Gaussian: its deviation is `sigma`.
  assert.ok(Math.abs(Math.sqrt(variance / sum) - sigma) < 0.3, `deviation ${Math.sqrt(variance)}`);
});

test("quads that map onto themselves leave the pixels alone, with no seam between them", () => {
  const width = 40;
  const height = 30;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data.set([(i * 7) % 256, (i * 13) % 256, 90, 255], i * 4);
  }
  const bounds = { left: 10, top: 10, right: 50, bottom: 40 };
  // Four quads that tile the layer: the seams run through the middle.
  const xs = [10, 30, 50];
  const ys = [10, 25, 40];
  const vertices = ys.flatMap((y) => xs.map((x) => ({ x: unit(x), y: unit(y) })));
  const quads = [
    [0, 1, 4, 3],
    [1, 2, 5, 4],
    [3, 4, 7, 6],
    [4, 5, 8, 7],
  ];
  const filter = { quads, vertices, warpedVertices: vertices } as PerspectiveWarp;
  const { bounds: out, image } = perspectiveWarp(
    { bounds, image: { width, height, data } },
    filter,
    { left: 0, top: 0, right: 100, bottom: 100 },
  );
  assert.deepEqual(out, bounds);
  assert.equal(image.data.length, data.length);
  for (let i = 0; i < data.length; i++) {
    assert.ok(
      Math.abs(image.data[i]! - data[i]!) <= 1,
      `value ${i}: ${image.data[i]} vs ${data[i]}`,
    );
  }
});

const grid = (xs: number[], ys: number[]) =>
  ys.flatMap((y) => xs.map((x) => ({ x: unit(x), y: unit(y) })));

function opaque(width: number, height: number) {
  return { width, height, data: new Uint8ClampedArray(width * height * 4).fill(255) };
}

test("the notch of three quads in an L is filled, even when its free corners are deformed", () => {
  // Cells of a 3x3 grid, without the bottom-left one: its corner is vertex 4.
  const vertices = grid([10, 30, 50], [10, 30, 50]);
  const quads = [
    [0, 1, 4, 3],
    [1, 2, 5, 4],
    [4, 5, 8, 7],
  ];
  assert.deepEqual(notchTriangles({ quads, vertices, warpedVertices: vertices }), [[4, 3, 7]]);

  const warpedVertices = vertices.map((v) => ({ ...v }));
  warpedVertices[3] = { x: unit(14), y: unit(30) };
  warpedVertices[7] = { x: unit(30), y: unit(46) };
  const bounds = { left: 10, top: 10, right: 50, bottom: 50 };
  const out = perspectiveWarp(
    { bounds, image: opaque(40, 40) },
    { quads, vertices, warpedVertices },
    { left: 0, top: 0, right: 100, bottom: 100 },
  );
  const alphaAt = (x: number, y: number) =>
    out.image.data[((y - out.bounds.top) * out.image.width + (x - out.bounds.left)) * 4 + 3]!;
  // Points inside the warped triangle (30,30) (14,30) (30,46), kept off its edges.
  const [a, b, c] = [
    [30, 30],
    [14, 30],
    [30, 46],
  ] as const;
  let checked = 0;
  for (let i = 1; i < 10; i++) {
    for (let j = 1; i + j < 10; j++) {
      const wb = i / 10;
      const wc = j / 10;
      const wa = 1 - wb - wc;
      const x = Math.floor(wa * a[0] + wb * b[0] + wc * c[0]);
      const y = Math.floor(wa * a[1] + wb * b[1] + wc * c[1]);
      if (wa < 0.2 || wb < 0.2 || wc < 0.2) continue;
      assert.equal(alphaAt(x, y), 255, `pixel ${x},${y} is transparent`);
      checked++;
    }
  }
  assert.ok(checked > 0);
});

test("an edge vertex whose two free edges are offset by 2 px is not a notch", () => {
  // Three quads around the missing bottom-left cell; the right edge steps by 2 px at vertex 3.
  const vertices = [
    [50, 10],
    [30, 10],
    [30, 30],
    [50, 30],
    [10, 10],
    [10, 30],
    [52, 50],
    [30, 50],
  ].map(([x, y]) => ({ x: unit(x!), y: unit(y!) }));
  const quads = [
    [0, 1, 2, 3],
    [4, 1, 2, 5],
    [6, 7, 2, 3],
  ];
  const filter = { quads, vertices, warpedVertices: vertices };
  assert.deepEqual(notchTriangles(filter), [[2, 5, 7]]);
  const out = perspectiveWarp(
    { bounds: { left: 10, top: 10, right: 52, bottom: 50 }, image: opaque(42, 40) },
    filter,
    { left: 0, top: 0, right: 100, bottom: 100 },
  );
  for (let y = 0; y < out.image.height; y++) {
    for (let x = 53 - out.bounds.left; x < out.image.width; x++) {
      assert.equal(out.image.data[(y * out.image.width + x) * 4 + 3], 0);
    }
  }
});

/** Warnings of a smart object with the given smart filters, read from a written fixture. */
async function warningsOf(
  list: Filter[],
  extra: Partial<AgLayer> = {},
  maskEnabled = true,
): Promise<string[]> {
  const layer = smartObjectLayer("Logo", { sourceId: "00000000-0000-4000-8000-000000000001" });
  layer.placedLayer!.filter = {
    enabled: true,
    validAtPosition: true,
    maskEnabled,
    maskLinked: true,
    maskExtendWithWhite: false,
    list,
  };
  Object.assign(layer, extra);
  const doc = await readPsdFile(await writeFixture([layer]), { pixels: true });
  return doc.warnings.map((w) => w.message);
}

const filterOf = (type: Filter["type"], filter: object) =>
  ({
    type,
    name: type,
    opacity: 1,
    blendMode: "normal",
    enabled: true,
    hasOptions: true,
    foregroundColor: { r: 0, g: 0, b: 0 },
    backgroundColor: { r: 255, g: 255, b: 255 },
    filter,
  }) as Filter;

test("the perspective warp reports the area its quads leave out, and only then", async () => {
  const vertices = grid([0, 8, 16], [0, 8, 16]);
  const warned = (quads: number[][]) =>
    warningsOf([filterOf("perspective warp", { quads, vertices, warpedVertices: vertices })]);
  const message = 'approximate: perspective warp outside its quads on "Logo"';
  const tiled = [
    [0, 1, 4, 3],
    [1, 2, 5, 4],
    [4, 5, 8, 7],
    [3, 4, 7, 6],
  ];
  assert.ok((await warned(tiled.slice(0, 3))).includes(message));
  assert.ok(!(await warned(tiled)).includes(message));
});

test("a perspective warp with malformed quads is reported at read time as stored pixels", async () => {
  const vertices = grid([0, 8, 16], [0, 8, 16]);
  // A quad needs four corners: this one has three.
  const quads = [[0, 1, 4]];
  const filter = filterOf("perspective warp", { quads, vertices, warpedVertices: vertices });
  const layer = smartObjectLayer("Logo", { sourceId: "00000000-0000-4000-8000-000000000001" });
  layer.placedLayer!.filter = {
    enabled: true,
    validAtPosition: true,
    maskEnabled: false,
    maskLinked: true,
    maskExtendWithWhite: false,
    list: [filter],
  };
  const doc = await readPsdFile(await writeFixture([layer]), { pixels: false });
  const [smart] = doc.layers;
  assert.equal(unrenderable(smart!), "the perspective warp has no usable quads");
  assert.deepEqual(
    doc.warnings.map(({ code, level, layerId }) => ({ code, level, layerId })),
    [{ code: "filter", level: "stored", layerId: smart!.id }],
  );
});

test("a displace filter without its map is reported, and a filter mask is said to be ignored", async () => {
  const displace = filterOf("displace", {
    horizontalScale: 10,
    verticalScale: 10,
    displacementMap: "stretch to fit",
    undefinedAreas: "repeat edge pixels",
    displacementFile: { signature: "8BIM", path: "C:\\nowhere\\map.psd" },
  });
  const warnings = await warningsOf([displace]);
  assert.ok(
    warnings.some((m) => m.startsWith('stored pixels: displace filter without its map on "Logo"')),
  );
  assert.ok(!warnings.some((m) => m.includes("filter mask")));

  const blur = filterOf("gaussian blur", { radius: { value: 2, units: "Pixels" } });
  const mask = { filterMask: { colorSpace: { r: 0, g: 0, b: 0 }, opacity: 1 } };
  const masked = await warningsOf([blur], mask);
  assert.ok(masked.includes('approximate: smart filter mask ignored on "Logo"'));
  const off = await warningsOf([blur], mask, false);
  assert.ok(!off.some((m) => m.includes("filter mask")));
});

test("a displace filter without its map keeps the stored pixels of the layer", async () => {
  const displace = filterOf("displace", {
    horizontalScale: 10,
    verticalScale: 10,
    displacementMap: "stretch to fit",
    undefinedAreas: "repeat edge pixels",
    displacementFile: { signature: "8BIM", path: "C:\\nowhere\\map.psd" },
  });
  const layer = smartObjectLayer("Logo", { sourceId: "00000000-0000-4000-8000-000000000001" });
  layer.placedLayer!.filter = {
    enabled: true,
    validAtPosition: true,
    maskEnabled: true,
    maskLinked: true,
    maskExtendWithWhite: false,
    list: [displace],
  };
  const doc = await readPsdFile(await writeFixture([layer]));
  const [smart] = doc.layers;
  assert.equal(unrenderable(smart!), "the displacement map is not available");
  const raster = renderDocument(doc);
  const at = (x: number, y: number) =>
    Array.from(raster.data.subarray((y * raster.width + x) * 4, (y * raster.width + x) * 4 + 4));
  // The 16 px layer of the fixture is drawn as stored (10, 20, 30), not recomputed.
  assert.deepEqual(at(5, 5), [10, 20, 30, 255]);
  assert.ok(!doc.warnings.some((w) => w.code === "smart-object"));
});

const MAP_FILTER = {
  horizontalScale: 10,
  verticalScale: 10,
  displacementMap: "stretch to fit",
  undefinedAreas: "repeat edge pixels",
  displacementFile: { signature: "8BIM", path: "C:\\nowhere\\map.png" },
};

async function displaceFixture(extra: Partial<AgLayer> = {}): Promise<string> {
  const layer = smartObjectLayer("Logo", { sourceId: "00000000-0000-4000-8000-000000000001" });
  layer.placedLayer!.filter = {
    enabled: true,
    validAtPosition: true,
    maskEnabled: true,
    maskLinked: true,
    maskExtendWithWhite: false,
    list: [filterOf("displace", MAP_FILTER)],
  };
  Object.assign(layer, extra);
  return writeFixture([layer]);
}

test("a displace filter without its map says nothing else about the filter", async () => {
  const mask = { filterMask: { colorSpace: { r: 0, g: 0, b: 0 }, opacity: 1 } };
  const doc = await readPsdFile(await displaceFixture(mask));
  assert.deepEqual(
    doc.warnings.map(({ code, level }) => ({ code, level })),
    [{ code: "filter", level: "stored" }],
  );
});

test("inspection finds the displacement map next to the PSD without decoding it", async () => {
  const path = await displaceFixture();
  const absent = await readPsdFile(path, { pixels: false });
  assert.equal(unrenderable(absent.layers[0]!), "the displacement map is not available");
  assert.match(absent.warnings[0]!.message, /no file at .*map\.png/);

  const png = await sharp({
    create: { width: 2, height: 2, channels: 3, background: { r: 128, g: 128, b: 128 } },
  })
    .png()
    .toBuffer();
  await writeFile(join(dirname(path), "map.png"), png);
  const present = await readPsdFile(path, { pixels: false });
  assert.equal(unrenderable(present.layers[0]!), undefined);
  assert.deepEqual(present.warnings, []);
});

test("a displacement map that is present but unreadable is reported as such", async () => {
  const path = await displaceFixture();
  await writeFile(join(dirname(path), "map.png"), "not an image");
  const doc = await readPsdFile(path);
  assert.equal(unrenderable(doc.layers[0]!), "the displacement map is not available");
  assert.match(doc.warnings[0]!.message, /not readable: .*map\.png/);
});

function unit(value: number) {
  return { value, units: "Pixels" as const };
}
