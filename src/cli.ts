#!/usr/bin/env node
import { parseArgs } from "node:util";
import { readPsdFile } from "./psd/read.ts";
import { formatInspect } from "./report.ts";

const USAGE = `Usage: calque <command> [options]

Commands:
  inspect <psd> [--json]   List layers, smart objects, selectors and warnings
`;

class UsageError extends Error {}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    return command === undefined ? 2 : 0;
  }
  if (command === "inspect") {
    let parsed;
    try {
      parsed = parseArgs({
        args: rest,
        options: { json: { type: "boolean" } },
        allowPositionals: true,
      });
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : String(error));
    }
    const { values, positionals } = parsed;
    const [file] = positionals;
    if (!file || positionals.length > 1) throw new UsageError("inspect takes one PSD path");
    const report = await readPsdFile(file, { pixels: false });
    process.stdout.write(
      values.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatInspect(report)}\n`,
    );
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
