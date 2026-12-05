#!/usr/bin/env node
import { parseArgs } from "node:util";
import { Document } from "./document.ts";
import { readPsdFile } from "./psd/read.ts";
import { coverWarning, formatInspect, formatVerify } from "./report.ts";
import { coverCandidate, verifyDocument, verifyLayers } from "./verify.ts";

const USAGE = `Usage: calque <command> [options]

Commands:
  inspect <psd> [--json]   List layers, smart objects, selectors and warnings
  render <psd> --out <png> [--width N] [--replace "<smart object>=<source>" ...]
         [--fit contain|cover|stretch] [--hide <layer> ...] [--stored-pixels]
         [--displacement-map <file>]
                           Compose the layers and write a PNG (or a JPEG for a .jpg path),
                           then print a JSON report on stdout
  verify <psd> [--json] [--stored-pixels] [--displacement-map <file>]
                           Compare the render with the preview stored in the file, and each
                           smart object with the pixels stored for it
  mcp                      Serve the document tools to an agent over stdio (MCP)

A source is an SVG, PNG or JPEG file, SVG text or a #rrggbb color, drawn at the size of the
smart object content (see "content" in inspect). A layer is a name, name#n or id:<n>.

Smart objects are recomputed from their content. --stored-pixels draws the pixels Photoshop
stored instead. A displace filter stores the path of its map, not the map: it is read next to
the PSD, or from --displacement-map (a PSD, PNG or JPEG file).
`;

class UsageError extends Error {}

function parse<T extends NonNullable<Parameters<typeof parseArgs>[0]>["options"]>(
  args: string[],
  options: T,
  command: string,
) {
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const [file] = parsed.positionals;
  if (!file || parsed.positionals.length > 1) throw new UsageError(`${command} takes one PSD path`);
  return { values: parsed.values, file };
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    return command === undefined ? 2 : 0;
  }
  if (command === "inspect") {
    const { values, file } = parse(rest, { json: { type: "boolean" } }, "inspect");
    const report = await readPsdFile(file, { pixels: false });
    // Only a plain layer spanning the document can cover it: read pixels just for that case.
    const cover = coverCandidate(report) ? coverWarning(await readPsdFile(file)) : undefined;
    if (cover) report.warnings.push(cover);
    process.stdout.write(
      values.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatInspect(report)}\n`,
    );
    return 0;
  }
  if (command === "verify") {
    const { values, file } = parse(
      rest,
      {
        json: { type: "boolean" },
        "stored-pixels": { type: "boolean" },
        "displacement-map": { type: "string" },
      },
      "verify",
    );
    const doc = await readPsdFile(file, { displacementMap: values["displacement-map"] });
    const result = verifyDocument(doc, { storedPixels: values["stored-pixels"] });
    const layers = verifyLayers(doc);
    process.stdout.write(
      values.json
        ? `${JSON.stringify({ ...result, layers }, null, 2)}\n`
        : `${formatVerify(result, layers)}\n`,
    );
    return 0;
  }
  if (command === "render") {
    const { values, file } = parse(
      rest,
      {
        out: { type: "string" },
        width: { type: "string" },
        replace: { type: "string", multiple: true },
        hide: { type: "string", multiple: true },
        fit: { type: "string" },
        "stored-pixels": { type: "boolean" },
        "displacement-map": { type: "string" },
      },
      "render",
    );
    if (!values.out) throw new UsageError("render needs --out <png>");
    const width = values.width === undefined ? undefined : Number(values.width);
    if (values.width !== undefined && !(/^\d+$/.test(values.width) && width! > 0)) {
      throw new UsageError("--width must be a positive integer");
    }
    const fit = values.fit ?? "contain";
    if (fit !== "contain" && fit !== "cover" && fit !== "stretch") {
      throw new UsageError("--fit must be contain, cover or stretch");
    }
    const replacements = (values.replace ?? []).map((spec) => {
      const at = spec.indexOf("=");
      if (at < 1 || at === spec.length - 1) {
        throw new UsageError(`--replace takes "<smart object>=<source>", got "${spec}"`);
      }
      return [spec.slice(0, at), spec.slice(at + 1)] as const;
    });
    const doc = await Document.open(file, {
      displacementMap: values["displacement-map"],
      storedPixels: values["stored-pixels"],
    });
    for (const layer of values.hide ?? []) doc.setVisible(layer, false);
    for (const [selector, source] of replacements) {
      // In order: a later replacement of a shared source wins.
      // oxlint-disable-next-line no-await-in-loop
      await doc.replaceSmartObject(selector, source, { fit });
    }
    const format = /\.jpe?g$/i.test(values.out) ? "jpeg" : "png";
    await doc.export(values.out, { format, width });
    const { width: docWidth, height: docHeight } = doc.psd;
    const outWidth = width ?? docWidth;
    const report = {
      out: values.out,
      width: outWidth,
      height: Math.round((docHeight * outWidth) / docWidth),
      ...doc.report(),
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }
  if (command === "mcp") {
    if (rest.length > 0) throw new UsageError("mcp takes no argument");
    const { serveMcp } = await import("./mcp.ts");
    serveMcp();
    // The server runs until the client closes stdin: exit through the event loop, not here.
    return 0;
  }
  throw new UsageError(`unknown command "${command}"`);
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`calque: ${error instanceof Error ? error.message : String(error)}\n`);
    if (error instanceof UsageError) process.stderr.write(`\n${USAGE}`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  },
);
