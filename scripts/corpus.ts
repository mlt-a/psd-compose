// Runs the document oracle (`calque verify`) on every PSD under $CALQUE_CORPUS and prints a
// markdown table. An optional argument keeps only the files whose path contains it.
// The corpus is real-world PSD files that are never committed.
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { readPsdFile } from "../src/psd/read.ts";
import { walkLayers } from "../src/psd/selector.ts";
import { verifyDocument } from "../src/verify.ts";

const root = process.env.CALQUE_CORPUS;
if (!root) {
  console.log("CALQUE_CORPUS is not set: skipping the corpus run.");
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
const QUALITY_DB = 40;

console.log(
  "| file | size | layers | smart objects | PSNR dB | max error | ms | oracle | not rendered |",
);
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");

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
    const ms = Math.round(performance.now() - start);
    const psnr = !result.available
      ? "no preview"
      : result.psnr === null
        ? "inf"
        : result.psnr.toFixed(1);
    const missing = result.missing.map(({ feature, count }) => `${feature} x${count}`).join("; ");
    const oracle = !result.available ? (result.caveat ?? "no preview") : (result.caveat ?? "ok");
    if (result.missing.length === 0 && result.available && !result.caveat) {
      clean++;
      if (result.psnr === null || result.psnr >= QUALITY_DB) cleanPassing++;
    }
    console.log(
      `| ${name} | ${report.width}x${report.height} | ${layers} | ${smart} | ${psnr} | ${result.maxError.toFixed(0)} | ${ms} | ${oracle} | ${missing} |`,
    );
    read++;
  } catch (error) {
    errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    console.log(`| ${name} | ERROR | | | | | | | |`);
  }
}

console.log(`\n${read} files read, ${errors.length} errors`);
console.log(
  `${cleanPassing} of ${clean} files with a meaningful oracle and no missing feature reach ${QUALITY_DB} dB`,
);
for (const error of errors) console.log(`- ${error}`);
process.exitCode = errors.length > 0 ? 1 : 0;
