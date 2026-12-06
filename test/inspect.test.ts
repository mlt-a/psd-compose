import assert from "node:assert/strict";
import { test } from "node:test";
import { readPsdFile } from "../src/psd/read.ts";
import { formatInspect } from "../src/report.ts";
import { resolveSelector, SelectorError, smartObjects } from "../src/psd/selector.ts";
import {
  guid,
  linkedFile,
  pixelLayer,
  smartObjectLayer,
  writeFixture,
} from "./fixtures/synthetic.ts";

test("two smart objects with the same name get distinct selectors", async () => {
  const path = await writeFixture(
    [
      smartObjectLayer("Logo", { sourceId: guid(1), x: 0 }),
      smartObjectLayer("Logo", { sourceId: guid(2), x: 20 }),
    ],
    [linkedFile(guid(1), "a.png"), linkedFile(guid(2), "b.png")],
  );
  const doc = await readPsdFile(path, { pixels: false });
  const [first, second] = smartObjects(doc);
  assert.ok(first && second);
  // Panel order is top to bottom: the last layer written is listed first.
  assert.equal(second.selector, "Logo#2");
  assert.equal(first.selector, "Logo#1");
  assert.deepEqual(resolveSelector(doc, "Logo#1"), [first]);
  assert.deepEqual(resolveSelector(doc, `id:${second.id}`), [second]);
  assert.deepEqual(resolveSelector(doc, "Logo"), [first, second]);
});

test("a hidden layer reports visible: false", async () => {
  const path = await writeFixture([
    pixelLayer("Shown"),
    pixelLayer("Masked out", { hidden: true }),
  ]);
  const report = await readPsdFile(path, { pixels: false });
  const byName = new Map(report.layers.map((layer) => [layer.name, layer]));
  assert.equal(byName.get("Masked out")?.visible, false);
  assert.equal(byName.get("Shown")?.visible, true);
  assert.match(formatInspect(report), /"Masked out".*hidden/);
});

test("smart objects that share a source are reported as shared", async () => {
  const path = await writeFixture(
    [
      smartObjectLayer("Front", { sourceId: guid(3), x: 0 }),
      smartObjectLayer("Back", { sourceId: guid(3), x: 20 }),
      smartObjectLayer("Other", { sourceId: guid(4), x: 40 }),
    ],
    [linkedFile(guid(3), "logo.png"), linkedFile(guid(4), "other.png")],
  );
  const doc = await readPsdFile(path, { pixels: false });
  const byName = new Map(smartObjects(doc).map((layer) => [layer.name, layer]));
  const front = byName.get("Front")!;
  const back = byName.get("Back")!;
  assert.deepEqual(front.smartObject?.sharedWith, [back.id]);
  assert.deepEqual(back.smartObject?.sharedWith, [front.id]);
  assert.deepEqual(byName.get("Other")?.smartObject?.sharedWith, []);
});

test("an unknown selector lists the available smart objects", async () => {
  const path = await writeFixture(
    [smartObjectLayer("Logo", { sourceId: guid(5) })],
    [linkedFile(guid(5), "a.png")],
  );
  const doc = await readPsdFile(path, { pixels: false });
  assert.throws(() => resolveSelector(doc, "Missing"), /Available: "Logo"/);
  assert.throws(() => resolveSelector(doc, "id:9999"), SelectorError);
});

test("an unsupported warp is reported as a warning, not dropped", async () => {
  const path = await writeFixture(
    [smartObjectLayer("Wavy", { sourceId: guid(6), warpStyle: "wave" })],
    [linkedFile(guid(6), "a.png")],
  );
  const doc = await readPsdFile(path, { pixels: false });
  const [wavy] = smartObjects(doc);
  assert.deepEqual(
    doc.warnings.map(({ code, level, feature, layerId }) => ({ code, level, feature, layerId })),
    [{ code: "warp", level: "stored", feature: "wave warp", layerId: wavy?.id }],
  );
  assert.match(formatInspect(doc), /stored pixels: wave warp on "Wavy"/);
});

test("smart objects inside groups are found and listed in panel order", async () => {
  const path = await writeFixture(
    [
      { name: "Group", children: [smartObjectLayer("Inner", { sourceId: guid(7) })] },
      pixelLayer("Bottom"),
    ],
    [linkedFile(guid(7), "a.png")],
  );
  const doc = await readPsdFile(path, { pixels: false });
  // Layers are written bottom to top, so the panel lists the last one first.
  assert.deepEqual(
    doc.layers.map((layer) => layer.name),
    ["Bottom", "Group"],
  );
  assert.equal(resolveSelector(doc, "Inner")[0]?.name, "Inner");
});

test("a vector mask the compositor approximates is reported as a warning", async () => {
  const knot = (x: number, y: number) => ({ linked: false, points: [x, y, x, y, x, y] });
  const layer = {
    ...pixelLayer("Shape"),
    vectorMask: {
      paths: [
        { open: false, fillRule: "even-odd" as const, knots: [knot(0, 0), knot(4, 0), knot(4, 4)] },
        { open: true, fillRule: "non-zero" as const, knots: [knot(0, 0), knot(4, 4)] },
      ],
    },
  };
  const doc = await readPsdFile(await writeFixture([layer]), { pixels: false });
  assert.deepEqual(
    doc.warnings.map(({ code, message }) => ({ code, message })),
    [
      {
        code: "vector-mask",
        message: 'approximate: vector mask even-odd fill rule, open path on "Shape"',
      },
    ],
  );
});

test("warnings on same-named smart objects name their selectors", async () => {
  const path = await writeFixture(
    [
      smartObjectLayer("Cup", { sourceId: guid(8), warpStyle: "wave", x: 0 }),
      smartObjectLayer("Cup", { sourceId: guid(8), warpStyle: "wave", x: 20 }),
    ],
    [linkedFile(guid(8), "a.png")],
  );
  const doc = await readPsdFile(path, { pixels: false });
  assert.deepEqual(
    doc.warnings.map(({ message }) => message),
    ['stored pixels: wave warp on "Cup#1"', 'stored pixels: wave warp on "Cup#2"'],
  );
});
