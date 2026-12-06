import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import {
  fillLayer,
  guid,
  pixelLayer,
  smartObjectLayer,
  writeFixture,
} from "./fixtures/synthetic.ts";

const CLI = join(import.meta.dirname, "../src/cli.ts");
const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "../package.json"), "utf8"));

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
    ["--hide-covers"],
    ["--width", "32"],
  ]) {
    const { status, stderr } = calque("-i", psd, ...option);
    assert.equal(status, 2, option.join(" "));
    assert.match(stderr, /needs -o/);
  }
});

test("--hide, --replace, --fit and --width with --verify get a dedicated usage error", async () => {
  const psd = await fixture();
  for (const option of [
    ["--hide", "Logo"],
    ["--hide-covers"],
    ["--replace", "Logo=#ff0000"],
    ["--fit", "cover"],
    ["--width", "32"],
  ]) {
    const { status, stderr } = calque("-i", psd, "--verify", ...option);
    assert.equal(status, 2, option.join(" "));
    assert.match(stderr, /cannot be combined with --verify/);
    assert.doesNotMatch(stderr, /needs -o/);
  }
});

test("--hide-covers hides the covering layers, and nothing is hidden without it", async () => {
  const psd = await writeFixture([
    smartObjectLayer("Logo", { sourceId: guid(1) }),
    pixelLayer("Delete this layer"),
  ]);
  const out = await outPath();
  const plain = calque("-i", psd, "-o", out, "--json");
  const before = JSON.parse(plain.stdout);
  assert.deepEqual(before.hiddenCovers, []);
  assert.ok(before.warnings.some((w: { code: string }) => w.code === "cover"));
  assert.equal(before.layers[0].visible, true);

  const { status, stdout } = calque("-i", psd, "-o", out, "--hide-covers", "--json");
  assert.equal(status, 0);
  const after = JSON.parse(stdout);
  assert.deepEqual(after.hiddenCovers, [before.layers[0].id]);
  assert.ok(!after.warnings.some((w: { code: string }) => w.code === "cover"));
  assert.deepEqual([after.layers[0].name, after.layers[0].visible], ["Delete this layer", false]);
});

test("--stored-pixels and --displacement-map need -o or --verify", async () => {
  const psd = await fixture();
  for (const option of [["--stored-pixels"], ["--displacement-map", "map.png"]]) {
    const { status, stderr } = calque("-i", psd, ...option);
    assert.equal(status, 2, option.join(" "));
    assert.match(stderr, /needs -o <file> or --verify/);
  }
});

test("a bad --width or --fit is a usage error", async () => {
  const psd = await fixture();
  const out = await outPath();
  for (const option of [
    ["--width", "0"],
    ["--width", "1.5"],
    ["--fit", "fill"],
  ]) {
    const { status } = calque("-i", psd, "-o", out, ...option);
    assert.equal(status, 2, option.join(" "));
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

test("a name shared by smart objects that are all hidden exits 1 and lists the candidates", async () => {
  const psd = await writeFixture([
    pixelLayer("Background"),
    smartObjectLayer("Logo", { sourceId: guid(1), hidden: true }),
    smartObjectLayer("Logo", { sourceId: guid(2), x: 20, hidden: true }),
  ]);
  const { status, stderr } = calque("-i", psd, "-o", await outPath(), "--replace", "Logo=#ff0000");
  assert.equal(status, 1);
  assert.match(stderr, /Ambiguous selector "Logo".*"Logo#1" \(id:\d+\), "Logo#2"/);
});

test("a name shared by smart objects replaces the visible ones in one entry", async () => {
  const psd = await writeFixture([
    pixelLayer("Background"),
    smartObjectLayer("Logo", { sourceId: guid(1), hidden: true }),
    smartObjectLayer("Logo", { sourceId: guid(2), x: 20 }),
    smartObjectLayer("Logo", { sourceId: guid(3), x: 40 }),
  ]);
  const { status, stdout } = calque(
    "-i",
    psd,
    "-o",
    await outPath(),
    "--json",
    "--replace",
    "Logo=#ff0000",
  );
  assert.equal(status, 0);
  const { replacements } = JSON.parse(stdout);
  assert.equal(replacements.length, 1);
  assert.deepEqual(
    replacements[0].affectedLayers.map((l: { selector: string }) => l.selector),
    ["Logo#1", "Logo#2"],
  );
});

test("--help prints the usage on stdout and exits 0", () => {
  const { status, stdout } = calque("--help");
  assert.equal(status, 0);
  assert.match(stdout, /Usage: calque -i/);
});

test("--version prints the package version and exits 0", () => {
  const { status, stdout } = calque("--version");
  assert.equal(status, 0);
  assert.equal(stdout, `${pkg.version}\n`);
});

test("no argument prints the usage and exits 2", () => {
  const { status, stdout } = calque();
  assert.equal(status, 2);
  assert.match(stdout, /Usage: calque -i/);
});

test("--replace recolors a fill layer and a smart object in command-line order", async () => {
  const psd = await writeFixture([
    pixelLayer("Background"),
    fillLayer("Tint", [255, 0, 0], { stored: [0, 255, 0, 255], rect: [0, 0, 8, 8] }),
    smartObjectLayer("Logo", { sourceId: guid(1) }),
  ]);
  const out = await outPath();
  const { status, stdout } = calque(
    "-i",
    psd,
    "-o",
    out,
    "--json",
    "--replace",
    "Tint=#ff0000",
    "--replace",
    "Logo=#00ff00",
    "--replace",
    "Tint=#0000ff",
  );
  assert.equal(status, 0);
  const report = JSON.parse(stdout);
  assert.equal(report.fills[0].color, "#0000ff");
  assert.deepEqual(
    report.replacements.map((r: { selector: string }) => r.selector),
    ["Tint", "Logo", "Tint"],
  );
  const { data, info } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
  // Away from the Logo: the recolored fill, not its stored green.
  const at = (40 * info.width + 40) * info.channels;
  assert.deepEqual([...data.subarray(at, at + 3)], [0, 0, 255]);
});

test("--replace refuses a file or SVG text on a fill layer, and lists the targets of an unknown one", async () => {
  const psd = await writeFixture([
    pixelLayer("Background"),
    fillLayer("Tint", [255, 0, 0]),
    smartObjectLayer("Logo", { sourceId: guid(1) }),
  ]);
  const out = await outPath();
  for (const source of ["logo.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>"]) {
    const { status, stderr } = calque("-i", psd, "-o", out, "--replace", `Tint=${source}`);
    assert.equal(status, 1, source);
    assert.match(stderr, /fill layer "Tint".*#rrggbb color/);
  }
  const { status, stderr } = calque("-i", psd, "-o", out, "--replace", "Nope=#ff0000");
  assert.equal(status, 1);
  assert.match(stderr, /Smart objects: "Logo" \(id:\d+\)\. Fill layers: "Tint" \(id:\d+\)/);
});
