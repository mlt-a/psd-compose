import assert from "node:assert/strict";
import { test } from "node:test";
import { readPsdFile } from "../src/psd/read.ts";
import { formatInspect, inspectReport } from "../src/report.ts";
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
  assert.equal(resolveSelector(doc, "Logo#1"), first);
  assert.equal(resolveSelector(doc, `id:${second.id}`), second);
  assert.throws(() => resolveSelector(doc, "Logo"), SelectorError);
});

test("a hidden layer reports visible: false", async () => {
  const path = await writeFixture([
    pixelLayer("Shown"),
    pixelLayer("Masked out", { hidden: true }),
  ]);
  const report = inspectReport(await readPsdFile(path, { pixels: false }));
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
