// Runs `calque inspect` on every PSD under $CALQUE_CORPUS and prints a markdown table.
// The corpus is real-world PSD files that are never committed.
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { readPsdFile } from "../src/psd/read.ts";
import { inspectReport } from "../src/report.ts";
import { walkLayers } from "../src/psd/selector.ts";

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

console.log("| file | size | layers | smart objects | warnings | ms |");
console.log("| --- | --- | --- | --- | --- | --- |");

let read = 0;
const errors: string[] = [];
for await (const file of psdFiles(root)) {
  const name = relative(root, file);
  const start = performance.now();
  try {
    const report = inspectReport(await readPsdFile(file, { pixels: false }));
    let layers = 0;
    let smart = 0;
    walkLayers(report.layers, (layer) => {
      layers++;
      if (layer.smartObject) smart++;
    });
    const ms = Math.round(performance.now() - start);
    console.log(
      `| ${name} | ${report.width}x${report.height} | ${layers} | ${smart} | ${report.warnings.length} | ${ms} |`,
    );
    read++;
  } catch (error) {
    errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    console.log(`| ${name} | ERROR | | | | |`);
  }
}

console.log(`\n${read} files read, ${errors.length} errors`);
for (const error of errors) console.log(`- ${error}`);
process.exitCode = errors.length > 0 ? 1 : 0;
