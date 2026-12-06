import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import {
  fillLayer,
  guid,
  pixel,
  pixelLayer,
  smartObjectLayer,
  stepLayer,
  writeFixture,
} from "./fixtures/synthetic.ts";

const CLI = join(import.meta.dirname, "../src/cli.ts");
const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "../package.json"), "utf8"));

function run(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
  });
  return { status, stdout, stderr };
}

async function fixture(): Promise<string> {
  return writeFixture([pixelLayer("Background"), smartObjectLayer("Logo", { sourceId: guid(1) })]);
}

async function outPath(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), "psd-compose-")), "out.png");
}

test("without -o, --json reports the file and writes nothing", async () => {
  const psd = await fixture();
  const { status, stdout } = run("-i", psd, "--json");
  assert.equal(status, 0);
  const report = JSON.parse(stdout);
  assert.equal(report.file, undefined);
  assert.equal(report.smartObjects[0].selector, "Logo");
});

test("with -o, the image is written and the report carries file", async () => {
  const out = await outPath();
  const { status, stdout } = run("-i", await fixture(), "-o", out, "--json");
  assert.equal(status, 0);
  assert.ok(existsSync(out));
  assert.deepEqual(JSON.parse(stdout).file, {
    path: out,
    format: "png",
    width: 64,
    height: 64,
    outputBytes: statSync(out).size,
  });
});

test("with -o and no --json, one line names the file and its size", async () => {
  const out = await outPath();
  const { status, stdout } = run("-i", await fixture(), "-o", out);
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
    const { status, stderr } = run("-i", psd, ...option);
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
    const { status, stderr } = run("-i", psd, "--verify", ...option);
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
  const plain = run("-i", psd, "-o", out, "--json");
  const before = JSON.parse(plain.stdout);
  assert.ok(before.warnings.some((w: { code: string }) => w.code === "cover"));
  assert.equal(before.layers[0].visible, true);

  const { status, stdout } = run("-i", psd, "-o", out, "--hide-covers", "--json");
  assert.equal(status, 0);
  const after = JSON.parse(stdout);
  assert.ok(!after.warnings.some((w: { code: string }) => w.code === "cover"));
  assert.deepEqual([after.layers[0].name, after.layers[0].visible], ["Delete this layer", false]);
});

test("--displace without -o is a usage error, and so are a malformed value and invalid options", async () => {
  const psd = await fixture();
  const out = await outPath();
  const missing = run("-i", psd, "--displace", "Logo=Background");
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--displace needs -o <file>/);
  for (const value of [
    "Logo",
    "Logo=",
    "Logo=Background@scale=fast",
    "Logo=Background@blur=-1",
    "Logo=Background@scale=5,scale=6",
    "Logo=Background@blur=1,extra=2",
  ]) {
    const { status, stderr } = run("-i", psd, "-o", out, "--displace", value);
    assert.equal(status, 2, value);
    assert.match(stderr, /--displace/, value);
  }
});

test("--displace reads the options after the last @, and keeps an @ in a layer name", async () => {
  // Gray 100 for x < 8 and 200 beyond: the mean under the logo (x 0..16) is 150, a step of 50
  // each way, so a scale of 10 reads the content 5 px away: left of the step to the left, right
  // of it to the right.
  const psd = await writeFixture([
    pixelLayer("Background"),
    stepLayer("Map@2x", 8),
    smartObjectLayer("Logo", { sourceId: guid(1) }),
  ]);
  const out = await outPath();
  const result = run(
    ...[
      "-i",
      psd,
      "-o",
      out,
      "--replace",
      "Logo=#ff0000",
      "--displace",
      "Logo=Map@2x@scale=10,blur=0",
    ],
  );
  assert.equal(result.status, 0, result.stderr);
  const raster = await sharp(out).raw().toBuffer();
  const red = (x: number) => raster[(8 * 64 + x) * 4] === 255 && raster[(8 * 64 + x) * 4 + 1] === 0;
  assert.deepEqual([3, 6, 9, 12].map(red), [false, true, true, false]);
});

test("--embroider without -o is a usage error, and so are a malformed value and invalid options", async () => {
  const psd = await fixture();
  const out = await outPath();
  const missing = run("-i", psd, "--embroider", "Logo");
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--embroider needs -o <file>/);
  for (const value of [
    "@thread=2",
    "Logo@thread=thick",
    "Logo@thread=0",
    "Logo@thread=2,thread=3",
    "Logo@angle=45,extra=1",
  ]) {
    const { status, stderr } = run("-i", psd, "-o", out, "--embroider", value);
    assert.equal(status, 2, value);
    assert.match(stderr, /--embroider/, value);
  }
});

test("--embroider reads the options after the last @, and changes the logo drawn", async () => {
  const psd = await writeFixture([
    pixelLayer("Background"),
    smartObjectLayer("Logo@2x", { sourceId: guid(1) }),
  ]);
  const render = async (...embroider: string[]) => {
    const out = await outPath();
    const result = run("-i", psd, "-o", out, "--replace", "Logo@2x=#ff0000", ...embroider);
    assert.equal(result.status, 0, result.stderr);
    return sharp(out).raw().toBuffer();
  };
  const flat = await render();
  const stitched = await render("--embroider", "Logo@2x@thread=1,angle=0");
  assert.notDeepEqual(stitched, flat);
  assert.deepEqual(await render("--embroider", "Logo@2x@thread=1,angle=0"), stitched);
});

test("--stored-pixels and --displacement-map need -o or --verify", async () => {
  const psd = await fixture();
  for (const option of [["--stored-pixels"], ["--displacement-map", "map.png"]]) {
    const { status, stderr } = run("-i", psd, ...option);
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
    const { status } = run("-i", psd, "-o", out, ...option);
    assert.equal(status, 2, option.join(" "));
  }
});

test("--verify with -o is a usage error", async () => {
  const out = await outPath();
  const { status } = run("-i", await fixture(), "--verify", "-o", out);
  assert.equal(status, 2);
  assert.ok(!existsSync(out));
});

test("--verify reports a verdict and exits 0", async () => {
  const { status, stdout } = run("-i", await fixture(), "--verify", "--json");
  assert.equal(status, 0);
  assert.ok("layers" in JSON.parse(stdout));
});

test("a positional argument, an unknown option or a missing -i exits 2 with the usage", async () => {
  const psd = await fixture();
  for (const args of [["inspect", psd], ["-i", psd, "--bogus"], ["--json"]]) {
    const { status, stderr } = run(...args);
    assert.equal(status, 2, args.join(" "));
    assert.match(stderr, /Usage: psd-compose -i/);
  }
});

test("a name shared by smart objects that are all hidden exits 1 and lists the candidates", async () => {
  const psd = await writeFixture([
    pixelLayer("Background"),
    smartObjectLayer("Logo", { sourceId: guid(1), hidden: true }),
    smartObjectLayer("Logo", { sourceId: guid(2), x: 20, hidden: true }),
  ]);
  const { status, stderr } = run("-i", psd, "-o", await outPath(), "--replace", "Logo=#ff0000");
  assert.equal(status, 1);
  assert.match(stderr, /Ambiguous selector "Logo".*"Logo#1" \(id:\d+\), "Logo#2"/);
});

test("--help prints the usage on stdout and exits 0", () => {
  const { status, stdout } = run("--help");
  assert.equal(status, 0);
  assert.match(stdout, /Usage: psd-compose -i/);
});

test("--version prints the package version and exits 0", () => {
  const { status, stdout } = run("--version");
  assert.equal(status, 0);
  assert.equal(stdout, `${pkg.version}\n`);
});

test("no argument prints the usage and exits 2", () => {
  const { status, stdout } = run();
  assert.equal(status, 2);
  assert.match(stdout, /Usage: psd-compose -i/);
});

test("--replace recolors a fill layer and a smart object in command-line order", async () => {
  const psd = await writeFixture([
    pixelLayer("Background"),
    fillLayer("Tint", [255, 0, 0], { stored: [0, 255, 0, 255], rect: [0, 0, 8, 8] }),
    smartObjectLayer("Logo", { sourceId: guid(1) }),
  ]);
  const out = await outPath();
  const { status, stdout } = run(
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
  const { data, info } = await sharp(out).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const raster = { width: info.width, height: info.height, data: new Uint8ClampedArray(data) };
  // Away from the Logo: the recolored fill, not its stored green.
  assert.deepEqual(pixel(raster, 40, 40), [0, 0, 255, 255]);
});

test("--replace refuses a file or SVG text on a fill layer, and lists the targets of an unknown one", async () => {
  const psd = await writeFixture([
    pixelLayer("Background"),
    fillLayer("Tint", [255, 0, 0]),
    smartObjectLayer("Logo", { sourceId: guid(1) }),
  ]);
  const out = await outPath();
  for (const source of ["logo.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>"]) {
    const { status, stderr } = run("-i", psd, "-o", out, "--replace", `Tint=${source}`);
    assert.equal(status, 1, source);
    assert.match(stderr, /fill layer "Tint".*#rrggbb color/);
  }
  const { status, stderr } = run("-i", psd, "-o", out, "--replace", "Nope=#ff0000");
  assert.equal(status, 1);
  assert.match(stderr, /Smart objects: "Logo" \(id:\d+\)\. Fill layers: "Tint" \(id:\d+\)/);
});

test("a color without # gets a hint, on a fill layer and on a smart object", async () => {
  const psd = await writeFixture([
    pixelLayer("Background"),
    fillLayer("Tint", [255, 0, 0]),
    smartObjectLayer("Logo", { sourceId: guid(1) }),
  ]);
  const out = await outPath();
  for (const target of ["Tint", "Logo"]) {
    const { status, stderr } = run("-i", psd, "-o", out, "--replace", `${target}=a8b693`);
    assert.equal(status, 1, target);
    assert.match(stderr, /"a8b693" looks like a color: write "#a8b693"/, target);
  }
  const { stderr } = run("-i", psd, "-o", out, "--replace", "Tint=logo.svg");
  assert.match(stderr, /takes a #rrggbb color, not "logo.svg"/);
});

test("the JSON report rounds the quad to 2 decimals", async () => {
  const psd = await writeFixture([
    smartObjectLayer("Logo", { sourceId: guid(1), x: 0.1 + 0.2, warpStyle: "none" }),
  ]);
  const { stdout } = run("-i", psd, "--json");
  for (const [x, y] of JSON.parse(stdout).smartObjects[0].quad) {
    assert.equal(x, Math.round(x * 100) / 100);
    assert.equal(y, Math.round(y * 100) / 100);
  }
  assert.doesNotMatch(stdout, /\d\.\d{3,}/);
});

test("--quality sets the JPEG quality and is refused elsewhere", async () => {
  const psd = await fixture();
  const dir = await mkdtemp(join(tmpdir(), "psd-compose-"));
  const size = (name: string, ...extra: string[]) => {
    const out = join(dir, name);
    assert.equal(run("-i", psd, "-o", out, ...extra).status, 0);
    return readFileSync(out).length;
  };
  assert.ok(size("low.jpg", "--quality", "5") < size("high.jpg", "--quality", "100"));

  const out = join(dir, "q.jpg");
  for (const bad of ["0", "101", "1.5", "abc"]) {
    const { status, stderr } = run("-i", psd, "-o", out, "--quality", bad);
    assert.equal(status, 2, bad);
    assert.match(stderr, /--quality must be an integer from 1 to 100/);
  }
  const png = run("-i", psd, "-o", join(dir, "q.png"), "--quality", "80");
  assert.equal(png.status, 2);
  assert.match(png.stderr, /--quality needs a \.jpg output/);
  const none = run("-i", psd, "--quality", "80");
  assert.equal(none.status, 2);
  assert.match(none.stderr, /--quality needs -o/);
});

test("--strict exits 1 on an unsupported warning, after printing the warnings", async () => {
  const psd = await writeFixture([
    pixelLayer("Background"),
    smartObjectLayer("Logo", { sourceId: guid(1) }),
  ]);
  const out = await outPath();
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><text>x</text></svg>";
  const warns = (json: string) =>
    JSON.parse(json).warnings.some((w: { level: string }) => w.level === "unsupported");

  const plain = run("-i", psd, "-o", out, "--replace", `Logo=${svg}`, "--json");
  assert.equal(plain.status, 0);
  assert.ok(warns(plain.stdout));

  const strict = run("-i", psd, "-o", out, "--replace", `Logo=${svg}`, "--json", "--strict");
  assert.equal(strict.status, 1);
  assert.ok(warns(strict.stdout));
  const text = run("-i", psd, "-o", out, "--replace", `Logo=${svg}`, "--strict");
  assert.equal(text.status, 1);
  assert.match(text.stdout, /unsupported: SVG text/);

  const clean = run("-i", psd, "-o", out, "--replace", "Logo=#ff0000", "--strict");
  assert.equal(clean.status, 0);
});

test("a placed logo keeps the warnings of its own SVG, so --strict fails on them", async () => {
  const psd = await writeFixture([
    pixelLayer("Background"),
    smartObjectLayer("Logo", { sourceId: guid(1) }),
  ]);
  const out = await outPath();
  const svg = join(await mkdtemp(join(tmpdir(), "psd-compose-")), "logo.svg");
  writeFileSync(
    svg,
    "<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><text>x</text></svg>",
  );
  const placed = run("-i", psd, "-o", out, "--replace", `Logo=${svg}@0.5,0.5,w=0.4`, "--strict");
  assert.equal(placed.status, 1);
  assert.match(placed.stdout, /unsupported: SVG text/);
});

test("--strict applies to describing and --verify", async () => {
  const clean = await fixture();
  assert.equal(run("-i", clean, "--strict").status, 0);
  assert.equal(run("-i", clean, "--verify", "--strict").status, 0);

  const psd = await writeFixture([
    { ...pixelLayer("Odd"), effects: { dropShadow: [{ enabled: true }] } },
  ]);
  const described = run("-i", psd, "--strict");
  assert.match(described.stdout, /unsupported/);
  assert.equal(described.status, 1);
  assert.equal(run("-i", psd, "--verify", "--strict").status, 1);
  assert.equal(run("-i", psd).status, 0);
});

test("a replacement that reaches a hidden layer says so, and a visible one stays silent", async () => {
  const psd = await writeFixture([
    pixelLayer("Background"),
    smartObjectLayer("Logo", { sourceId: guid(1), hidden: true }),
    smartObjectLayer("Other", { sourceId: guid(2), x: 20 }),
  ]);
  const hidden = run("-i", psd, "-o", await outPath(), "--replace", "Logo=#00ff00");
  assert.equal(hidden.status, 0);
  assert.match(hidden.stdout, /^wrote .* \(64x64\)\nreplaced "Logo": 1 layer \(1 hidden\)\n/);
  const visible = run("-i", psd, "-o", await outPath(), "--replace", "Other=#00ff00");
  assert.doesNotMatch(visible.stdout, /replaced/);
});

test("--replace places a logo with a suffix, and a path with an @ still loads", async () => {
  const psd = await fixture();
  const dir = await mkdtemp(join(tmpdir(), "psd-compose-"));
  const logo = join(dir, "me@home.svg");
  writeFileSync(
    logo,
    `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#ff0000"/></svg>`,
  );
  // Content 100x50 drawn in the 16x16 square at the top left: the logo covers its middle half.
  const placed = await outPath();
  const result = run("-i", psd, "-o", placed, "--replace", `Logo=${logo}@0.5,0.5,w=0.5,bg=#0000ff`);
  assert.equal(result.status, 0, result.stderr);
  const raster = await sharp(placed).raw().toBuffer();
  assert.deepEqual([...raster.subarray((8 * 64 + 8) * 4, (8 * 64 + 8) * 4 + 3)], [255, 0, 0]);
  assert.deepEqual([...raster.subarray((8 * 64 + 1) * 4, (8 * 64 + 1) * 4 + 3)], [0, 0, 255]);
  const plain = await outPath();
  const loaded = run("-i", psd, "-o", plain, "--replace", `Logo=${logo}`);
  assert.equal(loaded.status, 0, loaded.stderr);
  const full = await sharp(plain).raw().toBuffer();
  assert.deepEqual([...full.subarray((8 * 64 + 8) * 4, (8 * 64 + 8) * 4 + 3)], [255, 0, 0]);
});

test("a placement with --fit, or a malformed one, is a usage error", async () => {
  const psd = await fixture();
  const out = await outPath();
  const fit = run("-i", psd, "-o", out, "--replace", "Logo=a.svg@0.5,0.5,w=0.2", "--fit", "cover");
  assert.equal(fit.status, 2);
  assert.match(fit.stderr, /--fit cannot be combined with a placement/);
  const malformed = run("-i", psd, "-o", out, "--replace", "Logo=a.svg@0.5,0.5");
  assert.equal(malformed.status, 2);
  assert.match(malformed.stderr, /w= is required.*Expected "<source>@<x>,<y>,w=<width>/);
  assert.ok(!existsSync(out));
});
