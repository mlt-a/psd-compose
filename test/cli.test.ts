import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { guid, pixelLayer, smartObjectLayer, writeFixture } from "./fixtures/synthetic.ts";

const CLI = join(import.meta.dirname, "../src/cli.ts");

function calque(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
  });
  return { status, stdout, stderr };
}

async function fixture(): Promise<string> {
  return writeFixture([pixelLayer("Background"), smartObjectLayer("Logo", { sourceId: guid(1) })]);
}

async function outPath(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), "calque-")), "out.png");
}

test("without -o, --json reports the file and writes nothing", async () => {
  const psd = await fixture();
  const { status, stdout } = calque("-i", psd, "--json");
  assert.equal(status, 0);
  const report = JSON.parse(stdout);
  assert.equal(report.file, undefined);
  assert.equal(report.smartObjects[0].selector, "Logo");
});

test("with -o, the image is written and the report carries file", async () => {
  const out = await outPath();
  const { status, stdout } = calque("-i", await fixture(), "-o", out, "--json");
  assert.equal(status, 0);
  assert.ok(existsSync(out));
  assert.deepEqual(JSON.parse(stdout).file, { path: out, format: "png", width: 64, height: 64 });
});

test("with -o and no --json, one line names the file and its size", async () => {
  const out = await outPath();
  const { status, stdout } = calque("-i", await fixture(), "-o", out);
  assert.equal(status, 0);
  assert.ok(stdout.startsWith(`wrote ${out} (64x64)\n`));
});

test("--replace, --hide and --width without -o are usage errors", async () => {
  const psd = await fixture();
  for (const option of [
    ["--replace", "Logo=#ff0000"],
    ["--hide", "Logo"],
    ["--width", "32"],
  ]) {
    const { status, stderr } = calque("-i", psd, ...option);
    assert.equal(status, 2, option.join(" "));
    assert.match(stderr, /needs -o/);
  }
});

test("--verify with -o is a usage error", async () => {
  const out = await outPath();
  const { status } = calque("-i", await fixture(), "--verify", "-o", out);
  assert.equal(status, 2);
  assert.ok(!existsSync(out));
});

test("--verify reports a verdict and exits 0", async () => {
  const { status, stdout } = calque("-i", await fixture(), "--verify", "--json");
  assert.equal(status, 0);
  assert.ok("layers" in JSON.parse(stdout));
});

test("a positional argument, an unknown option or a missing -i exits 2 with the usage", async () => {
  const psd = await fixture();
  for (const args of [["inspect", psd], ["-i", psd, "--bogus"], ["--json"]]) {
    const { status, stderr } = calque(...args);
    assert.equal(status, 2, args.join(" "));
    assert.match(stderr, /Usage: calque -i/);
  }
});

test("an ambiguous selector exits 1 and lists the candidates", async () => {
  const psd = await writeFixture([
    pixelLayer("Background"),
    smartObjectLayer("Logo", { sourceId: guid(1) }),
    smartObjectLayer("Logo", { sourceId: guid(2), x: 20 }),
  ]);
  const { status, stderr } = calque("-i", psd, "-o", await outPath(), "--replace", "Logo=#ff0000");
  assert.equal(status, 1);
  assert.match(stderr, /Ambiguous selector "Logo", use one of: "Logo#1" \(id:\d+\), "Logo#2"/);
});
