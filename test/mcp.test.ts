import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { Layer } from "ag-psd";
import sharp from "sharp";
import { createServer } from "../src/mcp.ts";
import { guid, solidLayer, writeFixture } from "./fixtures/synthetic.ts";

const WHITE: [number, number, number, number] = [255, 255, 255, 255];
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="#ff0000"/></svg>`;

/** A smart object whose content is 40x40, placed on `rect`. */
function placed(name: string, sourceId: string, rect: [number, number, number, number]): Layer {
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
      warp: { style: "none" },
    },
  };
}

async function connect(): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer().connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

type Block = { type: string; text?: string; data?: string; mimeType?: string };

function parts(result: { content: unknown[] }) {
  const content = result.content as Block[];
  const text = content.find((b) => b.type === "text")!;
  const image = content.find((b) => b.type === "image");
  return { report: JSON.parse(text.text!), image };
}

test("open then replace returns the report and a decodable PNG preview", async () => {
  const path = await writeFixture([
    solidLayer("Background", WHITE),
    placed("Logo", guid(1), [4, 4, 44, 44]),
  ]);
  const client = await connect();
  const opened = parts(await client.callTool({ name: "open_document", arguments: { path } }));
  assert.equal(opened.report.id, "doc1");
  assert.equal(opened.report.smartObjects[0].selector, "Logo");
  assert.equal(opened.report.smartObjects[0].contentWidth, 40);
  assert.equal(opened.report.layers.length, 2);

  const replaced = parts(
    await client.callTool({
      name: "replace_smart_object",
      arguments: { document: "doc1", layer: "Logo", svg: SVG },
    }),
  );
  assert.equal(replaced.report.replacements[0].selector, "Logo");
  // The layer tree comes with open_document only.
  assert.equal(replaced.report.layers, undefined);
  assert.equal(replaced.image?.mimeType, "image/png");
  // Raw base64, not a data: URL.
  const png = Buffer.from(replaced.image!.data!, "base64");
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [64, 64]);
  const at = (24 * 64 + 24) * info.channels;
  assert.deepEqual([...data.subarray(at, at + 3)], [255, 0, 0]);
});

test("the preview of a large document fits in 1024 px", async () => {
  const size = 3000;
  const path = await writeFixture([solidLayer("Background", WHITE, {}, size)], [], size);
  const client = await connect();
  const { image } = parts(await client.callTool({ name: "open_document", arguments: { path } }));
  const meta = await sharp(Buffer.from(image!.data!, "base64")).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ["png", 1024, 1024]);
});

test("an unknown document id is a tool error and the server keeps working", async () => {
  const path = await writeFixture([solidLayer("Background", WHITE)]);
  const client = await connect();
  const failed = await client.callTool({
    name: "set_layer_visibility",
    arguments: { document: "doc9", layer: "Background", visible: false },
  });
  assert.equal(failed.isError, true);
  assert.match((failed.content[0] as Block).text!, /unknown document "doc9"/);
  const opened = await client.callTool({ name: "open_document", arguments: { path } });
  assert.notEqual(opened.isError, true);
});

test("replace_smart_object needs exactly one of source and svg", async () => {
  const path = await writeFixture([
    solidLayer("Background", WHITE),
    placed("Logo", guid(1), [4, 4, 44, 44]),
  ]);
  const client = await connect();
  await client.callTool({ name: "open_document", arguments: { path } });
  for (const extra of [{}, { svg: SVG, source: "#ff0000" }]) {
    // oxlint-disable-next-line no-await-in-loop
    const result = await client.callTool({
      name: "replace_smart_object",
      arguments: { document: "doc1", layer: "Logo", ...extra },
    });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /exactly one of/);
  }
});

test("a closed document can no longer be used", async () => {
  const path = await writeFixture([solidLayer("Background", WHITE)]);
  const client = await connect();
  await client.callTool({ name: "open_document", arguments: { path } });
  const closed = await client.callTool({ name: "close_document", arguments: { document: "doc1" } });
  assert.notEqual(closed.isError, true);
  const again = await client.callTool({ name: "close_document", arguments: { document: "doc1" } });
  assert.equal(again.isError, true);
});

test("set_layer_visibility hides a layer in the preview and the report", async () => {
  const path = await writeFixture([
    solidLayer("Background", WHITE),
    solidLayer("Block", [10, 20, 30, 255], { rect: [0, 0, 64, 64] }),
  ]);
  const client = await connect();
  await client.callTool({ name: "open_document", arguments: { path } });
  const hidden = parts(
    await client.callTool({
      name: "set_layer_visibility",
      arguments: { document: "doc1", layer: "Block", visible: false },
    }),
  );
  const { data, info } = await sharp(Buffer.from(hidden.image!.data!, "base64"))
    .raw()
    .toBuffer({ resolveWithObject: true });
  assert.deepEqual([...data.subarray(0, 3)], [255, 255, 255]);
  assert.equal(info.channels >= 3, true);
});

test("export_image writes the render at the requested width and format", async () => {
  const path = await writeFixture([solidLayer("Background", WHITE)]);
  const client = await connect();
  await client.callTool({ name: "open_document", arguments: { path } });
  const out = join(dirname(path), "out.jpg");
  const exported = parts(
    await client.callTool({
      name: "export_image",
      arguments: { document: "doc1", path: out, format: "jpeg", width: 32 },
    }),
  );
  assert.ok(exported.report.file);
  const meta = await sharp(out).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ["jpeg", 32, 32]);
});

test("a failed open does not consume a document id", async () => {
  const path = await writeFixture([solidLayer("Background", WHITE)]);
  const client = await connect();
  const failed = await client.callTool({
    name: "open_document",
    arguments: { path: `${path}.missing` },
  });
  assert.equal(failed.isError, true);
  const opened = parts(await client.callTool({ name: "open_document", arguments: { path } }));
  assert.equal(opened.report.id, "doc1");
});
