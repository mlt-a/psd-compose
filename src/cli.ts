#!/usr/bin/env node
import { parseArgs } from "node:util";
import { renderDocument } from "./composite/compose.ts";
import { writePng } from "./image-io.ts";
import { readPsdFile } from "./psd/read.ts";
import { formatInspect, formatVerify } from "./report.ts";
import { verifyDocument, verifyLayers } from "./verify.ts";

const USAGE = `Usage: calque <command> [options]

Commands:
  inspect <psd> [--json]   List layers, smart objects, selectors and warnings
  render <psd> --out <png> [--width N] [--stored-pixels] [--displacement-map <file>]
                           Compose the layers and write a PNG
  verify <psd> [--json] [--stored-pixels] [--displacement-map <file>]
                           Compare the render with the preview stored in the file, and each
                           smart object with the pixels stored for it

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
    const doc = await readPsdFile(file, { displacementMap: values["displacement-map"] });
    const raster = renderDocument(doc, { storedPixels: values["stored-pixels"] });
    await writePng(values.out, raster, width);
    const outWidth = width ?? raster.width;
    const report = {
      out: values.out,
      width: outWidth,
      height: Math.round((raster.height * outWidth) / raster.width),
      warnings: doc.warnings,
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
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
