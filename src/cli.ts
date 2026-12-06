#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { Document, inspectFile } from "./document.ts";
import { NUMBER, parseItems, parsePlacedSource } from "./placement.ts";
import type { PsdDocument, Warning } from "./psd/model.ts";
import { readPsdFile } from "./psd/read.ts";
import { walkLayers } from "./psd/selector.ts";
import { formatInspect, formatVerify } from "./report.ts";
import type { Replacement } from "./report.ts";
import { verifyDocument, verifyLayers } from "./verify.ts";

const USAGE = `Usage: psd-compose -i <psd> [options]

Without -o or --verify, describes the file. With -o, composes and writes an image.

  -i, --input <psd>        The PSD file (required)
  -o, --output <file>      Write the composed image: a PNG, or a JPEG for a .jpg path
      --replace "<layer>=<source>"
                           Replace a smart object's content, or recolor a solid color fill
                           layer with a #rrggbb color (repeatable, applied in order)
      --embroider "<layer>[@thread=<px>,angle=<deg>]"
                           Turn a smart object's content into an embroidered logo: rows of
                           stitches, a domed shape and a short shadow to the lower right.
                           thread is the width of a thread in document px (default: 2), angle
                           the direction of the threads in degrees (default: 45). Repeatable,
                           applied after --replace and before --displace
      --displace "<layer>=<source layer>[@scale=<n>,blur=<px>]"
                           Displace a smart object by the luminance of another layer, drawn
                           alone (hidden or not): bright pixels pull the content one way, dark
                           ones the other, around the mean under the smart object. scale is in
                           percent, 100 moves up to 128 px (default: 10); blur is a deviation
                           in px (default: 2). Repeatable, applied after --embroider
      --match-color        Adjust each --replace with a #rrggbb color until the layer composes
                           to that color (its mean color under the layer's coverage), whatever
                           its blend mode: up to 6 renders per color
      --hide <layer>       Hide a layer (repeatable, applied before the replacements)
      --hide-covers        Hide the layers a "cover" warning names ("Delete this layer"),
                           before --hide and --replace
      --fit contain|cover|stretch
                           How a replacement fills the content (default: contain)
      --width <n>          Resize the output to n pixels wide, ratio kept
      --quality <1-100>    JPEG quality (default: 92), for a .jpg output
      --verify             Compare the render with the preview stored in the file, and each
                           smart object with the pixels stored for it
      --stored-pixels      Draw the pixels Photoshop stored, not the recomputed smart objects
      --displacement-map <file>
                           Map for a displace filter (a PSD, PNG or JPEG file)
      --strict             Exit 1 when an "unsupported" warning remains (the warnings are
                           still printed)
      --json               Print the report as JSON on stdout
  -h, --help               Show this help
      --version            Show the version

A source is an SVG, PNG or JPEG file, SVG text or a #rrggbb color, drawn at the size of the
smart object content (see "content" when describing). A fill layer only takes a #rrggbb color.

A file can be placed in the content: "<layer>=<file>@<x>,<y>,w=<width>[,bg=#rrggbb]". x and y
are the center of the logo and w its width, all relative to the content (0 to 1, x and y may go
outside); its height follows its own ratio. bg fills the whole content. --fit does not apply.

A layer is a name or id:<n>. A duplicated smart object name also takes name#n. A shared name
is an error, except in --replace: it targets the visible smart objects with that name. A smart
object wins over a fill layer with the same name.

A displace filter stores the path of its map, not the map: it is read next to the PSD, or from
--displacement-map.

Exit codes: 0 success, 1 runtime error or --strict failure, 2 usage error.
`;

class UsageError extends Error {}

const OPTIONS = {
  input: { type: "string", short: "i" },
  output: { type: "string", short: "o" },
  replace: { type: "string", multiple: true },
  hide: { type: "string", multiple: true },
  "hide-covers": { type: "boolean" },
  embroider: { type: "string", multiple: true },
  displace: { type: "string", multiple: true },
  "match-color": { type: "boolean" },
  fit: { type: "string" },
  width: { type: "string" },
  quality: { type: "string" },
  strict: { type: "boolean" },
  verify: { type: "boolean" },
  "stored-pixels": { type: "boolean" },
  "displacement-map": { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
} as const;

const DISPLACE_SYNTAX = `"<layer>=<source layer>[@scale=<n>,blur=<px>]"`;
const EMBROIDER_SYNTAX = `"<layer>[@thread=<px>,angle=<deg>]"`;

/** Splits `<layer>=<value>` at the first `=`: neither side may be empty. */
function splitAssignment(spec: string, flag: string, syntax: string): [string, string] {
  const at = spec.indexOf("=");
  if (at < 1 || at === spec.length - 1) {
    throw new UsageError(`${flag} takes ${syntax}, got "${spec}"`);
  }
  return [spec.slice(0, at), spec.slice(at + 1)];
}

/**
 * Splits the options off a value: the text after the last `@` when it starts with one of `keys`
 * and `=` (a layer name may hold an `@`), read as numbers. `fail` builds the error.
 */
function splitOptions<K extends string>(
  value: string,
  keys: readonly K[],
  flag: string,
  syntax: string,
): { head: string; options: Partial<Record<K, number>>; fail: (why: string) => UsageError } {
  const at = value.lastIndexOf("@");
  const suffix = value.slice(at + 1);
  const fail = (why: string) =>
    new UsageError(`Invalid ${flag} options "@${suffix}": ${why}. Expected ${syntax}`);
  const options: Partial<Record<K, number>> = {};
  if (at < 0 || !new RegExp(`^(${keys.join("|")})=`, "i").test(suffix)) {
    return { head: value, options, fail };
  }
  const items = parseItems(suffix.split(","), keys, fail);
  for (const name of keys) {
    const text = items[name];
    if (text === undefined) continue;
    if (!NUMBER.test(text)) throw fail(`${name}= takes a number`);
    options[name] = Number(text);
  }
  return { head: value.slice(0, at), options, fail };
}

/** Splits a `--displace` value. */
function parseDisplace(spec: string): {
  selector: string;
  source: string;
  scale?: number;
  blur?: number;
} {
  const [selector, value] = splitAssignment(spec, "--displace", DISPLACE_SYNTAX);
  const { head, options, fail } = splitOptions(
    value,
    ["scale", "blur"],
    "--displace",
    DISPLACE_SYNTAX,
  );
  if ((options.blur ?? 0) < 0) throw fail("blur= must be 0 or more");
  if (head === "") throw new UsageError(`--displace takes ${DISPLACE_SYNTAX}, got "${spec}"`);
  return { selector, source: head, ...options };
}

/** Splits a `--embroider` value. */
function parseEmbroider(spec: string): { selector: string; thread?: number; angle?: number } {
  const { head, options, fail } = splitOptions(
    spec,
    ["thread", "angle"],
    "--embroider",
    EMBROIDER_SYNTAX,
  );
  if (head === "") throw new UsageError(`--embroider takes ${EMBROIDER_SYNTAX}, got "${spec}"`);
  if (options.thread !== undefined && !(options.thread > 0)) throw fail("thread= must be above 0");
  return { selector: head, ...options };
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function failsStrict(strict: boolean | undefined, warnings: Warning[]): number {
  return strict && warnings.some((w) => w.level === "unsupported") ? 1 : 0;
}

function warningLines(warnings: Warning[]): string[] {
  return warnings.length > 0 ? ["Warnings:", ...warnings.map((w) => `  ${w.message}`)] : [];
}

/** A replacement that reaches a hidden layer changes nothing on screen: say so. */
function hiddenNotes(psd: PsdDocument, replacements: Replacement[]): string[] {
  const hidden = new Set<number>();
  walkLayers(psd.layers, (layer) => {
    if (!layer.visible) hidden.add(layer.id);
  });
  return replacements.flatMap(({ selector, affectedLayers }) => {
    const count = affectedLayers.filter((l) => hidden.has(l.id)).length;
    if (count === 0) return [];
    const n = affectedLayers.length;
    return [`replaced "${selector}": ${n} layer${n === 1 ? "" : "s"} (${count} hidden)`];
  });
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
      values.embroider && "--embroider",
      values.displace && "--displace",
      values.hide && "--hide",
      values["hide-covers"] && "--hide-covers",
      values["match-color"] && "--match-color",
      values.fit !== undefined && "--fit",
      values.width !== undefined && "--width",
      values.quality !== undefined && "--quality",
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
    return failsStrict(values.strict, doc.warnings);
  }

  if (!render) {
    const { psd, report } = await inspectFile(input);
    process.stdout.write(values.json ? json(report) : `${formatInspect(psd, report.warnings)}\n`);
    return failsStrict(values.strict, report.warnings);
  }

  const width = values.width === undefined ? undefined : Number(values.width);
  if (values.width !== undefined && !(/^\d+$/.test(values.width) && width! > 0)) {
    throw new UsageError("--width must be a positive integer");
  }
  const quality = values.quality === undefined ? undefined : Number(values.quality);
  if (values.quality !== undefined) {
    if (!(/^\d+$/.test(values.quality) && quality! >= 1 && quality! <= 100)) {
      throw new UsageError("--quality must be an integer from 1 to 100");
    }
    if (!/\.jpe?g$/i.test(output)) throw new UsageError("--quality needs a .jpg output");
  }
  const fit = values.fit ?? "contain";
  if (fit !== "contain" && fit !== "cover" && fit !== "stretch") {
    throw new UsageError("--fit must be contain, cover or stretch");
  }
  const replacements = (values.replace ?? []).map((spec) => {
    const [selector, value] = splitAssignment(spec, "--replace", `"<layer>=<source>"`);
    try {
      return [selector, parsePlacedSource(value)] as const;
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : String(error));
    }
  });
  if (values.fit !== undefined && replacements.some(([, { placement }]) => placement)) {
    throw new UsageError(
      "--fit cannot be combined with a placement (@x,y,w=...): the placed logo keeps its own ratio",
    );
  }
  const embroideries = (values.embroider ?? []).map(parseEmbroider);
  const displacements = (values.displace ?? []).map(parseDisplace);
  const colors = replacements
    .map(([selector, { source }]) => [selector, source] as const)
    .filter(([, source]) => /^#[0-9a-f]{6}$/i.test(source.trim()));
  if (values["match-color"] && colors.length === 0) {
    throw new UsageError("--match-color needs a --replace with a #rrggbb color");
  }
  const doc = await Document.open(input, {
    displacementMap: values["displacement-map"],
    storedPixels: values["stored-pixels"],
  });
  if (values["hide-covers"]) doc.hideCovers();
  for (const layer of values.hide ?? []) doc.setVisible(layer, false);
  for (const [selector, { source, placement }] of replacements) {
    // In order: a later replacement of a shared source wins.
    // oxlint-disable-next-line no-await-in-loop
    await doc.replace(selector, source, { fit, placement });
  }
  for (const { selector, ...options } of embroideries) doc.embroider(selector, options);
  for (const { selector, source, ...options } of displacements)
    doc.displace(selector, source, options);
  const matches: string[] = [];
  if (values["match-color"]) {
    for (const [selector, target] of colors) {
      // Once every replacement is in: a color can depend on what the others draw.
      // oxlint-disable-next-line no-await-in-loop
      const matched = await doc.matchColor(selector, target);
      if (matched) {
        matches.push(
          `matched "${selector}": source ${matched.source} gives ${matched.composed} (target ${target.trim().toLowerCase()})`,
        );
      }
    }
  }
  const written = await doc.export(output, { width, quality });
  const report = doc.report();
  process.stdout.write(
    values.json
      ? json({ file: written, ...report })
      : `${[
          `wrote ${written.path} (${written.width}x${written.height})`,
          ...hiddenNotes(doc.psd, report.replacements),
          ...matches,
          ...warningLines(report.warnings),
        ].join("\n")}\n`,
  );
  return failsStrict(values.strict, report.warnings);
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(
      `psd-compose: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    if (error instanceof UsageError) process.stderr.write(`\n${USAGE}`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  },
);
