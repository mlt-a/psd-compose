// Runs the document and layer oracles (`psd-compose --verify`) on every PSD under $PSD_COMPOSE_CORPUS and
// prints a markdown table, then a summary of the layer oracle by placement. An optional argument
// keeps only the files whose path contains it.
// The corpus is real-world PSD files that are never committed.
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { readPsdFile } from "../src/psd/read.ts";
import { walkLayers } from "../src/psd/selector.ts";
import {
  DOCUMENT_PSNR_MIN,
  IDENTICAL_DB,
  LAYER_PSNR_MIN,
  PLACEMENTS,
  verifyDocument,
  verifyLayers,
} from "../src/verify.ts";
import type { LayerVerification } from "../src/verify.ts";

const root = process.env.PSD_COMPOSE_CORPUS;
if (!root) {
  console.log("PSD_COMPOSE_CORPUS is not set: skipping the corpus run.");
  process.exit(0);
}

async function* psdFiles(dir: string): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* psdFiles(path);
    else if (/\.psd$/i.test(entry.name)) yield path;
  }
}

const filter = process.argv[2];
const db = (v: number | null | undefined) =>
  v == null ? "-" : v >= IDENTICAL_DB ? "inf" : v.toFixed(1);
const compared: { file: string; layer: LayerVerification }[] = [];

console.log(
  "| file | size | layers | smart objects | PSNR dB | PSNR 1/4 dB | max error | ms | oracle | layer dB 1/4 (min) | not rendered |",
);
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");

let clean = 0;
let cleanPassing = 0;

let read = 0;
const errors: string[] = [];
for await (const file of psdFiles(root)) {
  const name = relative(root, file);
  if (filter && !name.includes(filter)) continue;
  const start = performance.now();
  try {
    const report = await readPsdFile(file);
    let layers = 0;
    let smart = 0;
    walkLayers(report.layers, (layer) => {
      layers++;
      if (layer.smartObject) smart++;
    });
    const result = verifyDocument(report);
    const layerResults = verifyLayers(report);
    for (const layer of layerResults) if (layer.available) compared.push({ file: name, layer });
    const measured = layerResults.filter((l) => l.available);
    const worst = db(
      measured.length > 0 ? Math.min(...measured.map((l) => l.psnrQuarterVisible!)) : undefined,
    );
    const ms = Math.round(performance.now() - start);
    const psnr = result.available ? db(result.psnr) : "no preview";
    const quarter = db(result.psnrQuarter);
    const missing = result.missing
      .map(({ level, feature, count }) => `${level}: ${feature} x${count}`)
      .join("; ");
    const oracle = result.caveat ?? (result.available ? "ok" : "no preview");
    if (result.missing.length === 0 && result.available && !result.caveat) {
      clean++;
      if (result.passed) cleanPassing++;
    }
    console.log(
      `| ${name} | ${report.width}x${report.height} | ${layers} | ${smart} | ${psnr} | ${quarter} | ${result.maxError.toFixed(0)} | ${ms} | ${oracle} | ${worst} | ${missing} |`,
    );
    read++;
  } catch (error) {
    errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    console.log(`| ${name} | ERROR | | | | | | | | |`);
  }
}

console.log(`\n${read} files read, ${errors.length} errors`);
console.log(
  `${cleanPassing} of ${clean} files with a meaningful oracle and no missing feature reach ${DOCUMENT_PSNR_MIN} dB at 1/4`,
);

console.log("\nLayer oracle, visible at 1/4 (recomputed smart object vs stored pixels):");
console.log(`| placement | layers | min dB | median dB | max dB | below ${LAYER_PSNR_MIN} dB |`);
console.log("| --- | --- | --- | --- | --- | --- |");
for (const kind of PLACEMENTS) {
  const group = compared.filter(({ layer }) => layer.kind === kind);
  const values = group.map(({ layer }) => layer.psnrQuarterVisible!).toSorted((a, b) => a - b);
  const median = values[Math.floor(values.length / 2)];
  const below = values.filter((v) => v < LAYER_PSNR_MIN).length;
  console.log(
    `| ${kind} | ${values.length} | ${db(values[0])} | ${db(median)} | ${db(values.at(-1))} | ${below} |`,
  );
}
console.log("\nLayer oracle, visible at 1/4, by smart filter:");
console.log(`| filter | layers | min dB | median dB | below ${LAYER_PSNR_MIN} dB |`);
console.log("| --- | --- | --- | --- | --- |");
for (const type of new Set(compared.flatMap(({ layer }) => layer.filters))) {
  const group = compared.filter(({ layer }) => layer.filters.includes(type));
  const values = group.map(({ layer }) => layer.psnrQuarterVisible!).toSorted((a, b) => a - b);
  const below = values.filter((v) => v < LAYER_PSNR_MIN).length;
  console.log(
    `| ${type} | ${values.length} | ${db(values[0])} | ${db(values[Math.floor(values.length / 2)])} | ${below} |`,
  );
}
console.log(`\nLayers below ${LAYER_PSNR_MIN} dB:`);
for (const { file, layer } of compared) {
  if (layer.passed === false) {
    console.log(
      `- ${file} ${layer.selector} [${[layer.kind, ...layer.filters].join(" + ")}] ${db(layer.psnrQuarterVisible)} dB visible at 1/4 (${db(layer.psnrQuarter)} unmasked at 1/4, ${db(layer.psnr)} raw)`,
    );
  }
}
for (const error of errors) console.log(`- ${error}`);
process.exitCode = errors.length > 0 ? 1 : 0;
