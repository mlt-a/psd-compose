import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { Layer } from "ag-psd";
import sharp from "sharp";
import { Document } from "../src/document.ts";
import { createServer } from "../src/mcp.ts";
import { guid, solidLayer, writeFixture } from "./fixtures/synthetic.ts";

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

async function connect(): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer().connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

type Block = { type: string; text?: string; data?: string };

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Block[];
  const report = JSON.parse(content.find((b) => b.type === "text")!.text!);
  return { report, image: content.find((b) => b.type === "image") };
}

test("inspect, render and the MCP tools report the same keys", async () => {
  const path = await fixture();
  const out = join(await mkdtemp(join(tmpdir(), "calque-")), "out.png");
  const inspected = await cliJson("inspect", path, "--json");
  const rendered = await cliJson("render", path, "--out", out);
  const { report: opened } = await call(await connect(), "open_document", { path });

  const reportKeys = (r: object) => Object.keys(r).filter((k) => k !== "file" && k !== "id");
  const expected = reportKeys(rendered).toSorted();
  assert.deepEqual(reportKeys(inspected).toSorted(), expected);
  assert.deepEqual(reportKeys(opened).toSorted(), expected);

  // Inspect draws nothing, so only the mean color is missing from a smart object.
  const smartKeys = (r: { smartObjects: object[] }) =>
    Object.keys(r.smartObjects[0]!)
      .filter((k) => k !== "averageColor")
      .toSorted();
  assert.deepEqual(smartKeys(inspected), smartKeys(rendered));
  assert.deepEqual(smartKeys(opened), smartKeys(rendered));
  assert.equal(inspected.smartObjects[0].averageColor, undefined);
  assert.ok(rendered.smartObjects[0].averageColor);
  assert.deepEqual(inspected.layers, rendered.layers);
  assert.deepEqual(rendered.file, { path: out, format: "png", width: 64, height: 64 });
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

test("an agent hides an ordinary layer with the id from the report alone", async () => {
  const path = await fixture();
  const client = await connect();
  const { report } = await call(client, "open_document", { path });
  const sticker = report.layers.find((l: { name: string }) => l.name === "Sticker");
  assert.deepEqual(
    [sticker.type, sticker.visible, sticker.bbox],
    ["pixel", true, { left: 0, top: 0, right: 20, bottom: 20 }],
  );

  const hidden = await call(client, "set_layer_visibility", {
    document: report.id,
    layer: `id:${sticker.id}`,
    visible: false,
  });
  const after = hidden.report.layers.find((l: { id: number }) => l.id === sticker.id);
  assert.equal(after.visible, false);
  const { data, info } = await sharp(Buffer.from(hidden.image!.data!, "base64"))
    .raw()
    .toBuffer({ resolveWithObject: true });
  const at = (5 * info.width + 5) * info.channels;
  assert.deepEqual([...data.subarray(at, at + 3)], [255, 255, 255]);
});

test("export infers the format from the extension and reports the file", async () => {
  const doc = await Document.open(await fixture());
  const dir = await mkdtemp(join(tmpdir(), "calque-"));
  assert.deepEqual(await doc.export(join(dir, "a.jpg"), { width: 32 }), {
    path: join(dir, "a.jpg"),
    format: "jpeg",
    width: 32,
    height: 32,
  });
  const forced = await doc.export(join(dir, "b.jpg"), { format: "png" });
  assert.deepEqual([forced.format, forced.width, forced.height], ["png", 64, 64]);
  const meta = await sharp(join(dir, "a.jpg")).metadata();
  assert.deepEqual([meta.format, meta.width], ["jpeg", 32]);
});
