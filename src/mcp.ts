import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { Document } from "./document.ts";
import { encodePreview } from "./image-io.ts";

const PREVIEW_SIDE = 1024;

const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

const documentId = z.string().describe("The `id` returned by open_document, for example doc1.");

/** Reports a problem to the agent as a tool result, so that it can read the reason and retry. */
function failure(error: unknown): CallToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return { isError: true, content: [{ type: "text", text: message }] };
}

/** Builds a server that keeps its open documents in memory, by id, until they are closed. */
export function createServer(): McpServer {
  const documents = new Map<string, Document>();
  let counter = 0;

  const server = new McpServer({ name: "calque", version });

  function find(id: string): Document {
    const doc = documents.get(id);
    if (!doc) {
      const open = [...documents.keys()].join(", ") || "none";
      throw new Error(`unknown document "${id}" (open documents: ${open})`);
    }
    return doc;
  }

  /**
   * The report of the document as JSON, then a preview of the current render. The layer tree is
   * large and only open_document needs to send it: later calls leave it out.
   */
  async function answer(
    id: string,
    doc: Document,
    extra: object = {},
    withLayers = false,
  ): Promise<CallToolResult> {
    const { layers, ...rest } = doc.report();
    const report = { id, ...extra, ...rest, ...(withLayers && { layers }) };
    const preview = await encodePreview(doc.render(), PREVIEW_SIDE);
    return {
      content: [
        { type: "text", text: JSON.stringify(report, null, 2) },
        { type: "image", data: preview.toString("base64"), mimeType: "image/png" },
      ],
    };
  }

  /** Runs a tool body and turns what it throws into an error result. */
  function guarded<A>(body: (args: A) => Promise<CallToolResult>) {
    return async (args: A): Promise<CallToolResult> => {
      try {
        return await body(args);
      } catch (error) {
        return failure(error);
      }
    };
  }

  server.registerTool(
    "open_document",
    {
      title: "Open a PSD",
      description: [
        "Open a PSD mock-up and return its report and a preview. Always call this first.",
        "Returns an `id` that the other tools take as `document`.",
        "Read the report before drawing anything:",
        "- `smartObjects` lists the smart objects. Each has a `selector` (pass it as `layer`),",
        "  and `contentWidth` x `contentHeight`: draw your SVG with that viewBox, so the logo has",
        "  the shape of the area it is placed on.",
        "  `replaceable: false` says the tool would refuse it, with the `reason`.",
        "- `layers` is the whole layer tree, sent by this tool only: pass `id:<id>` as `layer` to",
        "  set_layer_visibility.",
        '- `warnings` names what the engine cannot draw. A warning with `code: "cover"` means a top',
        "  layer (often an instruction sheet) hides the mock-up: hide it with set_layer_visibility",
        '  (`layer: "id:<id>"`) before judging the preview.',
        "The preview is the document as it stands, at most 1024 px on its longest side.",
      ].join("\n"),
      inputSchema: z.object({
        path: z.string().describe("Path of the .psd file on this machine."),
      }),
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ path }) => {
      const doc = await Document.open(path);
      // The id is taken before any await: two concurrent opens must not share one.
      const id = `doc${++counter}`;
      documents.set(id, doc);
      try {
        return await answer(id, doc, {}, true);
      } catch (error) {
        // An id the agent never received would leak the document.
        documents.delete(id);
        throw error;
      }
    }),
  );

  server.registerTool(
    "replace_smart_object",
    {
      title: "Replace a smart object",
      description: [
        "Put new content in a smart object (a placed layer such as a logo or a print area) and",
        "return the updated report and preview. The mock-up warps it (perspective, mesh) as it",
        "warped the original.",
        "- Take `layer` from `smartObjects[].selector` in the report.",
        "- Give exactly one of `svg` (SVG text) or `source` (path of an SVG, PNG or JPEG file, or a",
        "  `#rrggbb` color).",
        "- Draw the SVG with a viewBox of `contentWidth` x `contentHeight` from the report, so that",
        "  its proportions match the area. The default fit `contain` keeps its ratio and leaves the",
        "  rest transparent.",
        "- Layers that share one source change together: `replacements[].affectedLayers` lists them.",
        "- A smart object the engine cannot redraw is refused with the reason.",
        "Look at the preview after each replacement: check the placement, the colors and that no",
        "covering layer hides the result.",
      ].join("\n"),
      inputSchema: z.object({
        document: documentId,
        layer: z.string().describe("Selector of the smart object: a name, name#n or id:<n>."),
        svg: z.string().optional().describe("SVG text. Exclusive with `source`."),
        source: z
          .string()
          .optional()
          .describe("Path of an SVG, PNG or JPEG file, or a #rrggbb color. Exclusive with `svg`."),
        fit: z
          .enum(["contain", "cover", "stretch"])
          .optional()
          .describe("contain (default) keeps the ratio; cover fills and crops; stretch distorts."),
      }),
      annotations: { destructiveHint: false },
    },
    guarded(async ({ document, layer, svg, source, fit }) => {
      if ((svg === undefined) === (source === undefined)) {
        throw new Error("give exactly one of `svg` or `source`");
      }
      if (svg !== undefined && !/<svg[\s>]/.test(svg)) {
        throw new Error("`svg` must be SVG text (it has no <svg> element)");
      }
      const doc = find(document);
      await doc.replaceSmartObject(layer, svg ?? source!, { fit });
      return answer(document, doc);
    }),
  );

  server.registerTool(
    "set_layer_visibility",
    {
      title: "Show or hide a layer",
      description: [
        "Show or hide any layer or group, then return the updated report and preview. Hiding a",
        "group hides its children.",
        'Use it to hide the layer named by a `code: "cover"` warning, or any layer that gets in',
        "the way of the logo: take its `id` from the `layers` of open_document and pass `id:<id>`.",
        "The change is in memory: the PSD file is not modified.",
      ].join("\n"),
      inputSchema: z.object({
        document: documentId,
        layer: z.string().describe("Selector of the layer: a name, name#n or id:<n>."),
        visible: z.boolean().describe("true to show the layer, false to hide it."),
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    guarded(async ({ document, layer, visible }) => {
      const doc = find(document);
      doc.setVisible(layer, visible);
      return answer(document, doc);
    }),
  );

  server.registerTool(
    "export_image",
    {
      title: "Export the render",
      description: [
        "Write the current render of the document to an image file and return the report and",
        "the preview. Call it when the preview looks right.",
        "The file is a PNG, or a JPEG (transparency flattened onto white). Without `format`, a",
        ".jpg or .jpeg path gives a JPEG and any other path a PNG. `width` resizes the image and",
        "keeps its ratio; omit it for the full size of the document. A .psd path is refused.",
      ].join("\n"),
      inputSchema: z.object({
        document: documentId,
        path: z.string().describe("Path of the file to write. Existing files are overwritten."),
        format: z
          .enum(["png", "jpeg"])
          .optional()
          .describe("png or jpeg. Default: from the extension of `path`."),
        width: z.number().int().positive().optional().describe("Width in pixels of the file."),
      }),
    },
    guarded(async ({ document, path, format, width }) => {
      const doc = find(document);
      const file = await doc.export(path, { format, width });
      return answer(document, doc, { file });
    }),
  );

  server.registerTool(
    "close_document",
    {
      title: "Close a document",
      description: "Free the memory of a document. Its id is invalid afterwards.",
      inputSchema: z.object({ document: documentId }),
    },
    guarded(async ({ document }) => {
      find(document);
      documents.delete(document);
      return { content: [{ type: "text", text: JSON.stringify({ closed: document }) }] };
    }),
  );

  return server;
}

/** Serves the tools on stdin and stdout until the client closes the pipe. */
export function serveMcp(): void {
  serveStdio(createServer);
}
