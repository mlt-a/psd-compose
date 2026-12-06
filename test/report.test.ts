import { execFile } from "node:child_process";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { promisify } from "node:util";
import type { Layer } from "ag-psd";
import sharp from "sharp";
import { Document } from "../src/document.ts";
import { fillLayer, guid, pixel, solidLayer, writeFixture } from "./fixtures/synthetic.ts";

const run = promisify(execFile);
const CLI = join(import.meta.dirname, "../src/cli.ts");
const WHITE: [number, number, number, number] = [255, 255, 255, 255];

/** A smart object whose content is 40x40, placed on `rect`. */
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
      placed: guid(7),
      type: "raster",
      transform: [left, top, right, top, right, bottom, left, bottom],
      width: 40,
      height: 40,
      warp: { style: warpStyle },
    },
  };
}

async function fixture(): Promise<string> {
  return writeFixture([
    solidLayer("Background", WHITE),
    placed("Logo", guid(1), [24, 24, 64, 64]),
    placed("Cup", guid(2), [0, 40, 20, 60], "arc"),
    solidLayer("Sticker", [255, 0, 0, 255], { rect: [0, 0, 20, 20] }),
  ]);
}

async function cliJson(...args: string[]) {
  const { stdout } = await run(process.execPath, [CLI, ...args]);
  return JSON.parse(stdout);
}

test("describing and rendering report the same keys", async () => {
  const path = await fixture();
  const out = join(await mkdtemp(join(tmpdir(), "psd-compose-")), "out.png");
  const inspected = await cliJson("-i", path, "--json");
  const rendered = await cliJson("-i", path, "-o", out, "--json");

  const reportKeys = (r: object) => Object.keys(r).filter((k) => k !== "file");
  const expected = reportKeys(rendered).toSorted();
  assert.deepEqual(reportKeys(inspected).toSorted(), expected);

  // Describing draws nothing, so only the mean color is missing from a smart object.
  const smartKeys = (r: { smartObjects: object[] }) =>
    Object.keys(r.smartObjects[0]!)
      .filter(
        (k) => !["averageColor", "composedAverageColor", "sourceSize", "renderScale"].includes(k),
      )
      .toSorted();
  assert.deepEqual(smartKeys(inspected), smartKeys(rendered));
  assert.equal(inspected.smartObjects[0].averageColor, undefined);
  assert.ok(rendered.smartObjects[0].averageColor);
  assert.deepEqual(inspected.layers, rendered.layers);
  assert.deepEqual(rendered.file, {
    path: out,
    format: "png",
    width: 64,
    height: 64,
    outputBytes: (await stat(out)).size,
  });
});

test("smart objects say whether they are replaceable, and why not", async () => {
  const doc = await Document.open(await fixture());
  const byName = new Map(doc.report().smartObjects.map((s) => [s.selector, s]));
  assert.equal(byName.get("Logo")?.replaceable, true);
  assert.equal(byName.get("Logo")?.reason, undefined);
  assert.equal(byName.get("Cup")?.replaceable, false);
  assert.match(byName.get("Cup")?.reason ?? "", /arc warp is not rendered/);
  await assert.rejects(doc.replaceSmartObject("Cup", "#ff0000"), /arc warp is not rendered/);
});

test("layers that share a source list each other, and a refusal on one blocks both", async () => {
  const doc = await Document.open(
    await writeFixture([
      solidLayer("Background", WHITE),
      placed("Front", guid(1), [0, 0, 20, 20]),
      placed("Back", guid(1), [30, 30, 50, 50], "arc"),
    ]),
  );
  const [back, front] = doc.report().smartObjects;
  assert.deepEqual(front?.sharedWith, [back?.id]);
  assert.equal(front?.replaceable, false);
  assert.match(front?.reason ?? "", /"Back" shares its content: .*arc warp/);
});

test("export infers the format from the extension and reports the file", async () => {
  const doc = await Document.open(await fixture());
  const dir = await mkdtemp(join(tmpdir(), "psd-compose-"));
  assert.deepEqual(await doc.export(join(dir, "a.jpg"), { width: 32 }), {
    path: join(dir, "a.jpg"),
    format: "jpeg",
    width: 32,
    height: 32,
    outputBytes: (await stat(join(dir, "a.jpg"))).size,
  });
  const forced = await doc.export(join(dir, "b.jpg"), { format: "png" });
  assert.deepEqual([forced.format, forced.width, forced.height], ["png", 64, 64]);
  const meta = await sharp(join(dir, "a.jpg")).metadata();
  assert.deepEqual([meta.format, meta.width], ["jpeg", 32]);
});

/** `#rrggbb` as numbers. */
function channels(hex: string | undefined): number[] {
  assert.match(hex ?? "", /^#[0-9a-f]{6}$/);
  return [1, 3, 5].map((i) => parseInt(hex!.slice(i, i + 2), 16));
}

function assertClose(actual: number[], expected: number[]) {
  assert.ok(
    actual.every((v, i) => Math.abs(v - expected[i]!) <= 1),
    `${actual} is not within 1 of ${expected}`,
  );
}

test("the composed average of a fill under a half mask is the color of the masked area", async () => {
  const doc = await Document.open(
    await writeFixture([
      solidLayer("Left", [255, 0, 0, 255], { rect: [0, 0, 32, 64] }),
      solidLayer("Right", [0, 0, 255, 255], { rect: [32, 0, 64, 64] }),
      fillLayer("Tint", [0, 255, 0], {
        opacity: 0.5,
        mask: { rect: [0, 0, 32, 64], value: 255, defaultColor: 0 },
      }),
    ]),
  );
  const report = doc.report();
  const shown = pixel(doc.render(), 5, 5);
  assert.notDeepEqual(shown.slice(0, 3), [255, 0, 0]);
  assertClose(channels(report.fills[0]?.composedAverageColor), shown.slice(0, 3));
});

test("a clipped layer is weighted by the alpha of its base", async () => {
  const doc = await Document.open(
    await writeFixture([
      solidLayer("Background", WHITE),
      solidLayer("Base", [0, 0, 255, 255], {
        mask: { rect: [0, 0, 32, 64], value: 128, defaultColor: 255 },
      }),
      fillLayer("Paint", [255, 0, 0], { clipping: true }),
    ]),
  );
  const render = doc.render();
  const left = pixel(render, 5, 5).slice(0, 3);
  const right = pixel(render, 50, 5).slice(0, 3);
  assert.notDeepEqual(left, right);
  const half = 128 / 255;
  const expected = left.map((v, i) => (v * half + right[i]!) / (half + 1));
  assertClose(channels(doc.report().fills[0]?.composedAverageColor), expected);
});

test("a fill inside a group under a half mask is weighted by the mask of the group", async () => {
  const halfMask = solidLayer("m", [0, 0, 0, 255], {
    mask: { rect: [0, 0, 32, 64], value: 255, defaultColor: 0 },
  }).mask;
  const doc = await Document.open(
    await writeFixture([
      solidLayer("Left", [255, 0, 0, 255], { rect: [0, 0, 32, 64] }),
      solidLayer("Right", [0, 0, 255, 255], { rect: [32, 0, 64, 64] }),
      {
        name: "Group",
        blendMode: "normal",
        mask: halfMask,
        children: [fillLayer("Tint", [0, 255, 0])],
      },
    ]),
  );
  assertClose(channels(doc.report().fills[0]?.composedAverageColor), [0, 255, 0]);
});

test("a fill inside a clipped group is weighted by the alpha of the base of the group", async () => {
  const doc = await Document.open(
    await writeFixture([
      solidLayer("Left", [255, 0, 0, 255], { rect: [0, 0, 32, 64] }),
      solidLayer("Right", [0, 0, 255, 255], { rect: [32, 0, 64, 64] }),
      solidLayer("Base", [255, 255, 255, 255], { rect: [0, 0, 32, 64] }),
      {
        name: "Group",
        blendMode: "normal",
        clipping: true,
        children: [fillLayer("Tint", [0, 255, 0])],
      },
    ]),
  );
  assertClose(channels(doc.report().fills[0]?.composedAverageColor), [0, 255, 0]);
});

test("a hidden layer shows nowhere, so it has no composed average", async () => {
  const doc = await Document.open(
    await writeFixture([solidLayer("Background", WHITE), fillLayer("Tint", [0, 255, 0])]),
  );
  assert.ok(doc.report().fills[0]?.composedAverageColor);
  doc.setVisible("Tint", false);
  assert.equal(doc.report().fills[0]?.composedAverageColor, undefined);
});

test("sourceSize and renderScale follow a replacement drawn finer than the content", async () => {
  const doc = await Document.open(
    await writeFixture([
      solidLayer("Background", WHITE),
      placed("Big", guid(1), [0, 0, 64, 64]),
      placed("Logo", guid(2), [24, 24, 64, 64]),
    ]),
  );
  const [before] = doc.report().smartObjects;
  assert.equal(before?.sourceSize, undefined);
  await doc.replaceSmartObject(
    "Big",
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>',
  );
  await doc.replaceSmartObject("Logo", "#00ff00");
  const byName = new Map(doc.report().smartObjects.map((s) => [s.selector, s]));
  // 64 placed over a 40 content is 1.6 times: the SVG is drawn at 4 times the content.
  assert.deepEqual(byName.get("Big")?.sourceSize, { width: 160, height: 160 });
  assert.equal(byName.get("Big")?.renderScale, 4);
  assert.deepEqual(byName.get("Logo")?.sourceSize, { width: 40, height: 40 });
  assert.equal(byName.get("Logo")?.renderScale, 1);
  assert.deepEqual(channels(byName.get("Logo")?.composedAverageColor), [0, 255, 0]);
});
