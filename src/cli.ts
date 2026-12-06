#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { Document, inspectFile } from "./document.ts";
import type { Warning } from "./psd/model.ts";
import { readPsdFile } from "./psd/read.ts";
import { resolveReplaceTarget } from "./psd/selector.ts";
import { formatInspect, formatVerify } from "./report.ts";
import { verifyDocument, verifyLayers } from "./verify.ts";

const USAGE = `Usage: calque -i <psd> [options]

Without -o or --verify, describes the file. With -o, composes and writes an image.

  -i, --input <psd>        The PSD file (required)
  -o, --output <file>      Write the composed image: a PNG, or a JPEG for a .jpg path
      --replace "<layer>=<source>"
                           Replace a smart object's content, or recolor a solid color fill
                           layer with a #rrggbb color (repeatable, applied in order)
      --hide <layer>       Hide a layer (repeatable, applied before the replacements)
      --hide-covers        Hide the opaque instruction layers on top ("Delete this layer"),
                           the ones a "cover" warning names (before --hide and --replace)
      --fit contain|cover|stretch
                           How a replacement fills the content (default: contain)
      --width <n>          Resize the output to n pixels wide, ratio kept
      --verify             Compare the render with the preview stored in the file, and each
                           smart object with the pixels stored for it
      --stored-pixels      Draw the pixels Photoshop stored, not the recomputed smart objects
      --displacement-map <file>
                           Map for a displace filter (a PSD, PNG or JPEG file)
      --json               Print the report as JSON on stdout
  -h, --help               Show this help
      --version            Show the version

A source is an SVG, PNG or JPEG file, SVG text or a #rrggbb color, drawn at the size of the
smart object content (see "content" when describing). A fill layer only takes a #rrggbb color.
A layer is a name, name#n or id:<n>. For --replace, a smart object wins over a fill layer
with the same name. A name shared by several smart objects replaces the visible ones, and fails
when none is visible: use name#n or id:<n> to pick one.

A displace filter stores the path of its map, not the map: it is read next to the PSD, or from
--displacement-map.

Exit codes: 0 success, 1 runtime error, 2 usage error.
`;

class UsageError extends Error {}

const OPTIONS = {
  input: { type: "string", short: "i" },
  output: { type: "string", short: "o" },
  replace: { type: "string", multiple: true },
  hide: { type: "string", multiple: true },
  "hide-covers": { type: "boolean" },
  fit: { type: "string" },
  width: { type: "string" },
  verify: { type: "boolean" },
  "stored-pixels": { type: "boolean" },
  "displacement-map": { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
} as const;

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function warningLines(warnings: Warning[]): string[] {
  return warnings.length > 0 ? ["Warnings:", ...warnings.map((w) => `  ${w.message}`)] : [];
}

async function main(argv: string[]): Promise<number> {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true }));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (values.version) {
    const url = new URL("../package.json", import.meta.url);
    process.stdout.write(`${JSON.parse(await readFile(url, "utf8")).version}\n`);
    return 0;
  }
  if (argv.length === 0) {
    process.stdout.write(USAGE);
    return 2;
  }
  if (positionals.length > 0) {
    throw new UsageError(`unexpected argument "${positionals[0]}": the PSD goes with -i`);
  }
  const input = values.input;
  if (!input) throw new UsageError("-i <psd> is required");

  const output = values.output;
  if (output === "") throw new UsageError("-o needs a file path");
  const render = output !== undefined;
  if (values.verify && render) throw new UsageError("--verify and -o cannot be combined");
  if (!render) {
    const needsOutput = [
      values.replace && "--replace",
      values.hide && "--hide",
      values["hide-covers"] && "--hide-covers",
      values.fit !== undefined && "--fit",
      values.width !== undefined && "--width",
    ].filter(Boolean);
    if (needsOutput.length > 0) {
      const options = needsOutput.join(", ");
      throw new UsageError(
        values.verify
          ? `${options} render an image and cannot be combined with --verify`
          : `${options} needs -o <file>`,
      );
    }
  }
  if (!render && !values.verify) {
    const unused = [
      values["stored-pixels"] && "--stored-pixels",
      values["displacement-map"] !== undefined && "--displacement-map",
    ].filter(Boolean);
    if (unused.length > 0) throw new UsageError(`${unused.join(", ")} needs -o <file> or --verify`);
  }

  if (values.verify) {
    const doc = await readPsdFile(input, { displacementMap: values["displacement-map"] });
    const result = verifyDocument(doc, { storedPixels: values["stored-pixels"] });
    const layers = verifyLayers(doc);
    process.stdout.write(
      values.json ? json({ ...result, layers }) : `${formatVerify(result, layers)}\n`,
    );
    return 0;
  }

  if (!render) {
    const { psd, report } = await inspectFile(input);
    process.stdout.write(values.json ? json(report) : `${formatInspect(psd, report.warnings)}\n`);
    return 0;
  }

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
      throw new UsageError(`--replace takes "<layer>=<source>", got "${spec}"`);
    }
    return [spec.slice(0, at), spec.slice(at + 1)] as const;
  });
  const doc = await Document.open(input, {
    displacementMap: values["displacement-map"],
    storedPixels: values["stored-pixels"],
  });
  if (values["hide-covers"]) doc.hideCovers();
  for (const layer of values.hide ?? []) doc.setVisible(layer, false);
  for (const [selector, source] of replacements) {
    const target = resolveReplaceTarget(doc.psd, selector);
    if (target.kind === "fill") {
      if (!/^#[0-9a-f]{6}$/i.test(source.trim())) {
        throw new Error(
          `Cannot replace fill layer "${target.layer.name}" with "${source}": a fill layer takes a #rrggbb color`,
        );
      }
      doc.setFillColor(selector, source);
      continue;
    }
    // In order: a later replacement of a shared source wins.
    // oxlint-disable-next-line no-await-in-loop
    await doc.replaceSmartObject(selector, source, { fit });
  }
  const written = await doc.export(output, { width });
  const report = doc.report();
  process.stdout.write(
    values.json
      ? json({ file: written, ...report })
      : `${[`wrote ${written.path} (${written.width}x${written.height})`, ...warningLines(report.warnings)].join("\n")}\n`,
  );
  return 0;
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
