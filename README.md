# calque

Headless PSD editor for agents. Replace a smart object in a mock-up with an SVG logo, get a realistic image back, with measures that tell you how far to trust it.

- No Photoshop, no network, no canvas: a TypeScript compositor on top of [ag-psd](https://github.com/Agamnentzar/ag-psd).
- Operations, not scripts: open a PSD, replace a smart object, recolor a fill layer, hide a layer, export.
- Every run can print a JSON report (layers, smart object sizes, colors, warnings). The image is written to a file.
- What the engine cannot draw is named in a warning. Nothing is skipped silently.

## Install

From a clone, until the package is published to npm:

```sh
pnpm install
pnpm build
node dist/cli.js -i mockup.psd
```

Requires Node 22.18 or later. Once published, the command is `calque`.

## Usage

One command, no subcommand. Like `ffmpeg`, the options choose what happens.

```sh
calque -i mockup.psd                      # describe the file
calque -i mockup.psd -o out.png --replace "Design=logo.svg" --width 2000
calque -i mockup.psd --verify             # compare with the preview stored in the file
```

### Describe: `calque -i <psd> [--json]`

Lists the layer tree, top to bottom as in the Photoshop layers panel: blend mode, opacity, masks, clipping, and for each smart object its selector, placement quad, content size, warp, filters and the layers that share its source. Warnings name every feature the engine does not render.

`--json` prints the [report](#the-report), without a render (so no `averageColor`).

A selector is the layer name, `name#n` (the n-th one in panel order) when the name is duplicated, or `id:<n>`. Only smart objects get a `name#n`: other layers take a name or `id:<n>`.

Mock-ups often hold several smart objects with one name, such as a hidden `Design#1` and a visible `Design#2`, or two visible `Screen` layers. `--replace` with the bare name targets all the visible ones. A layer is visible when it and its parent groups are. `name#n` and `id:<n>` target exactly one.

### Render: `calque -i <psd> -o <file> [options]`

Composes the document and writes a PNG (or a JPEG for a `.jpg` path, quality 92, no chroma subsampling so that fine dark lines stay sharp). Without `--json`, it prints `wrote out.png (1600x1200)` and the warnings. With `--json`, it prints the report, with `file`.

```sh
calque -i mockup.psd -o out.png \
  --hide "Delete this layer" \
  --replace "Design=logo.svg" --fit contain --width 2000
```

- `--replace "<smart object>=<source>"`: repeatable. A source is a path to an SVG, PNG or JPEG file, SVG text, or a `#rrggbb` color. It is drawn at the size of the smart object content (`contentWidth` x `contentHeight` in the report), then placed through the same perspective or mesh as the original.
- `--replace "<fill layer>=#rrggbb"`: recolors a solid color fill layer. The stored pixels are ignored: the layer is drawn from the new color, with its mask, fill opacity, clipping and blend mode. A file or SVG text is refused, and so is a gradient or pattern fill (exit 1).
- `--hide <layer>`: repeatable. Many mock-ups carry an opaque instruction layer on top. The report warns (`code: "cover"`, with the layer `id`) and never hides it unless you ask.
- `--hide-covers`: hides every layer a `cover` warning names, in one command. Off by default. A warning names one layer at a time, so it repeats until none is left (hiding one instruction layer can uncover another). A smart object or a fill layer is never hidden: it is what `--replace` targets, and its warning stays. The report lists the ids in `hiddenCovers`.
- `--fit contain|cover|stretch`: `contain` (default) keeps the ratio and leaves the rest transparent.
- `--width N`: resizes the output, ratio kept.
- `--stored-pixels`: draws smart objects from the pixels Photoshop stored, not from their content.
- `--displacement-map <file>`: the map of a displace filter, when the PSD does not carry it.

A `--replace` selector names a smart object first, then a fill layer. A name shared by both goes to the smart object: use `id:<n>` for the fill layer. An unknown or ambiguous selector lists the smart objects and the fill layers.

A name shared by several smart objects replaces the visible ones. If none is visible, it is an error that lists the candidates: pick one with `name#n` or `id:<n>`. A name shared by several fill layers is always an error. `--hide` stays strict: a name shared by several layers is an error.

`--hide-covers` applies first, then all `--hide`, then the `--replace` in command-line order. Layers that share one source change together. The report lists them, with every layer a bare name matched, in one `replacements[]` entry under `affectedLayers`. A recolor lists the fill layer as `id:<n>`.

`--replace`, `--hide`, `--hide-covers`, `--fit` and `--width` without `-o` are usage errors: they would do nothing. With `--verify` they are usage errors too: it compares against the stored preview.

### Verify: `calque -i <psd> --verify [--json]`

Measures how close the render is to what Photoshop stored in the file, and ends with a verdict: whether the document reaches 40 dB and how many smart objects reach 33 dB. See [Fidelity](#fidelity). With `--json`, each smart object and the document carry `passed` (`null` when nothing was compared) and PSNR values are capped at 100 (identical). `--verify` and `-o` cannot be combined. `--stored-pixels` and `--displacement-map` apply here too.

### Exit codes

- `0`: success. A fidelity verdict that fails does not change it.
- `1`: runtime error (unreadable file, ambiguous selector, refused replacement or recolor).
- `2`: usage error. The message and the usage go to stderr.

## For agents

Read the JSON on stdout, then open the PNG. The cycle:

1. Describe the file: `calque -i mockup.psd --json`.
2. Read `smartObjects[]`: `selector`, `contentWidth` x `contentHeight` (draw the logo with that aspect ratio) and `replaceable` (`reason` says why not).
3. Read `warnings[]`. A `cover` warning names a layer that hides the mock-up: `--hide-covers` hides it (or `--hide id:<n>` for one layer).
4. Render, covers included, in one command: `calque -i mockup.psd --hide-covers --replace "Design=logo.svg" -o out.png --json`. A bare name replaces every visible smart object with that name: no need for one `--replace` per copy. `--hide-covers` makes the describe pass optional when you already know the smart object names.
5. To recolor a solid color fill layer, read `fills[]` and add `--replace "Background color=#e8d8c0"` (or `id:<n>`). It takes only a `#rrggbb` color.
6. Open `out.png`. Check `replacements[].affectedLayers` and the remaining warnings.

### Compose the artwork

To set the position, a background color or several logos on one face, draw a wrapper SVG instead of composing a raster with another tool.

- Size it `contentWidth` x `contentHeight` (from the report).
- Add a `<rect>` for the background.
- Place each logo with `<image x y width height href="logo.svg"/>`. An SVG, PNG or JPEG file works.
- A relative `href` is read from the folder of the wrapper file (the working directory for SVG text). A missing file gives a `source` warning that names the `href`.

```xml
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800">
  <rect width="1200" height="800" fill="#f4efe6"/>
  <image href="logo.svg" x="300" y="250" width="600" height="300"/>
</svg>
```

```sh
calque -i mockup.psd -o out.png --replace "Design=wrapper.svg"
```

This is the recommended way to set position, background and several logos. The wrapper already has the right ratio: use the default `--fit` or `--fit stretch`.

## The report

`calque -i <psd> --json` and the render (`-o`, which adds `file`) return the same report:

| Key            | Content                                                                                              |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| `document`     | `width`, `height`                                                                                    |
| `layers`       | The layer tree, top to bottom: `id`, `name`, `type`, `visible`, `bbox`, `children`                   |
| `smartObjects` | `selector`, `id`, `visible`, `quad`, `contentWidth`, `contentHeight`, `warp`, `filters`, `replaceable`, `reason` (when not replaceable), `sharedWith`, `averageColor` (when rendered) |
| `fills`        | Solid color fill layers: `id`, `name`, `color` (the new color after a recolor)                       |
| `replacements` | The replacements and recolors made so far, with the layers they changed                              |
| `hiddenCovers` | Ids of the covering layers `--hide-covers` hid, top to bottom (empty otherwise)                      |
| `warnings`     | See [Warnings](#warnings)                                                                            |

Any layer can be targeted with `id:<id>`, for example to hide the layer a `cover` warning names. A hidden covering layer stays in `layers` with `visible: false`, and its warning is gone.

## Supported PSD features

| Feature                                                                     | Status                                                              |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Pixel layers, groups (pass-through and isolated), opacity, fill opacity     | Supported                                                           |
| Blend modes (all separable and non-separable modes)                         | Supported. Dissolve is drawn as normal, with a warning              |
| Pixel masks (default color, density, feather), clipping                     | Supported. Feather is approximated, with a warning                  |
| Vector masks                                                                | Supported. Some path cases are approximated, with a warning         |
| Solid color fills, curves, vibrance                                         | Supported. Vibrance is an approximation of Photoshop's, not exact   |
| Pattern overlay                                                             | Supported. Scale and angle are approximated, with a warning         |
| Smart objects: embedded PSD, PNG, JPEG, perspective transform               | Supported                                                           |
| Smart objects: custom mesh warp (including quilt slices)                    | Supported. Quilt slices are approximated, with a warning            |
| Smart filters: gaussian blur, perspective warp, displace                    | Supported. Filter masks and displace tiling are ignored, with a warning |
| Preset warps (arc, flag, wave...)                                           | Not supported: stored pixels kept, with a warning. Such a smart object cannot be replaced: the tool says why |
| Cylinder warp                                                               | Approximated, with a warning: drawn as a projection lattice, not as Photoshop's warping patches. See [docs/fidelity.md](docs/fidelity.md#cylinder-warp) |
| Other adjustments, layer effects, gradient and pattern fills, other smart filters | Not supported: ignored, with a warning                        |
| Text layers                                                                 | Not supported: stored pixels used, with a warning                   |
| CMYK, Lab, 16 and 32-bit documents                                          | Not supported: warning                                              |

### Warnings

Each warning has a `code` (its category), a `level`, a `feature` and, when it is about a layer, a `layerId`. Its `message` reads `<level>: <feature> on "<layer>" (<detail>)`, where `<layer>` is the selector of a smart object, else the layer name.

| Level         | Meaning                                                                                                   |
| ------------- | --------------------------------------------------------------------------------------------------------- |
| `unsupported` | Ignored: the render is wrong where it shows.                                                              |
| `stored`      | Drawn from the pixels Photoshop stored: right as it stands.                                                      |
| `approximate` | Drawn, close to Photoshop but not the same.                                                               |
| `notice`      | Not about rendering, for example a covering layer.                                                        |

| Code           | About                                                                         |
| -------------- | ----------------------------------------------------------------------------- |
| `color-mode`   | A document that is not RGB                                                    |
| `bit-depth`    | A document that is not 8 bits per channel                                     |
| `blend-mode`   | Dissolve (approximate) and unknown modes                                      |
| `fill`         | Gradient and pattern fills                                                    |
| `adjustment`   | Vibrance (approximate) and adjustments other than curves                      |
| `effect`       | Layer effects other than pattern overlay, and pattern overlay limits          |
| `mask`         | Pixel mask feather (approximate)                                              |
| `vector-mask`  | Even-odd fill, open paths, density and feather of vector masks                |
| `text`         | Text layers (stored)                                                          |
| `warp`         | Preset warps and unusable meshes or cylinder values (stored), cylinder warps and quilt slices (approximate) |
| `filter`       | Smart filters: unknown ones, unusable quads, a missing displacement map (stored), filter masks and displace options (approximate) |
| `smart-object` | A smart object content that cannot be read (stored)                           |
| `embedded`     | A warning from a PSD embedded in a smart object, with its own level           |
| `source`       | What a replacement source loses, for example SVG text                         |
| `cover`        | A top layer that hides the document (notice). `layerId` names it              |

`calque --verify` lists the `unsupported` and `approximate` features of a file. Stored pixels are Photoshop's own render: they are not counted as missing.

Colors are blended in the encoded sRGB space, as Photoshop does, in 8 bits. Fonts: SVG text is not drawn (system fonts are off so that a render does not depend on the machine): convert text to paths.

## Fidelity

There is no Photoshop here, but every PSD already holds Photoshop's own result. `calque --verify` uses it as an oracle:

- **Layer oracle**: the pixels Photoshop stored for a smart object are its rendering of the content. calque recomputes the layer from the content and compares.
- **Document oracle**: the flattened preview stored in the file is Photoshop's composite. calque recomposes the layers and compares.

The measure is a PSNR in dB, with the maximum error beside it. The headline figure is taken at 1/4 resolution (a 4x4 average on both sides) and, for layers, over what is visible once the layer and group masks apply. Why: Photoshop's resampler places pixels with a sub-pixel phase that calque does not copy. A quarter pixel of phase costs about 11 dB at full resolution, which says nothing about the placement. At 1/4, a quad that is off by 2 px falls to about 30 dB and a sub-pixel phase difference stays above 33 dB. So 33 dB at 1/4 means "placed where Photoshop placed it", not "identical pixels". The raw PSNR is kept in the output for those who want it.

Every constant tuned against these measures, with the figure it reached and what stays unexplained, is in [docs/fidelity.md](docs/fidelity.md). The mesh warp semantics (control points in content space, bicubic Bezier patches, a homography onto the placement quad) follow the warp notes of Patchy (MIT), which were validated against Photoshop.

Two limits to know:

- The document oracle only works for files whose stored preview shows the mock-up. Many mock-ups store a preview of their instruction layer, or a blank page: `--verify` says so and compares nothing.
- Features marked "approximated" in the table can pass or fail the bar. `--verify` lists the unsupported and approximate features of each file.

## Development

```sh
pnpm check
```

Tests build synthetic PSD files in a temporary directory. No PSD file is committed.

To run `--verify` on a folder of PSD files you own, set `CALQUE_CORPUS`:

```sh
CALQUE_CORPUS=/path/to/psd-folder pnpm corpus
```

## License

MIT, see `LICENSE`. Dependencies keep their own licenses: [`@resvg/resvg-js`](https://github.com/yisibl/resvg-js) (SVG rendering) is MPL-2.0, `ag-psd` is MIT, `sharp` is Apache-2.0.
