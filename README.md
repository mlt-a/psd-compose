# calque

Headless PSD editor for agents. Replace a smart object in a mock-up with an SVG logo, get a realistic image back, with measures that tell you how far to trust it.

- No Photoshop, no network, no canvas: a TypeScript compositor on top of [ag-psd](https://github.com/Agamnentzar/ag-psd).
- Operations, not scripts: open a PSD, replace a smart object, hide a layer, export.
- Every operation returns a JSON report (layers, smart object sizes, colors, warnings) and a preview image.
- What the engine cannot draw is named in a warning. Nothing is skipped silently.

## Install

From a clone, until the package is published to npm:

```sh
pnpm install
pnpm build
node dist/cli.js inspect mockup.psd
```

Requires Node 22.18 or later. Once published, the command is `calque`.

## CLI

### `calque inspect <psd> [--json]`

Lists the layer tree, top to bottom as in the Photoshop layers panel: blend mode, opacity, masks, clipping, and for each smart object its selector, placement quad, content size, warp, filters and the layers that share its source. Warnings name every feature the engine does not render.

`--json` prints the [report](#the-report): the same shape as `render` and the MCP tools, without a render (so no `averageColor`).

A selector is the layer name, `name#n` (the n-th one in panel order) when the name is duplicated, or `id:<n>`.

### `calque render <psd> --out <file> [options]`

Composes the document and writes a PNG (or a JPEG for a `.jpg` path). A JSON report goes to stdout.

```sh
calque render mockup.psd --out out.png \
  --hide "Delete this layer" \
  --replace "Design=logo.svg" --fit contain --width 2000
```

- `--replace "<smart object>=<source>"`: repeatable. A source is a path to an SVG, PNG or JPEG file, SVG text, or a `#rrggbb` color. It is drawn at the size of the smart object content (`contentWidth` x `contentHeight` in the report), then placed through the same perspective or mesh as the original.
- `--hide <layer>`: repeatable. Many mock-ups carry an opaque instruction layer on top. The report warns (`code: "cover"`, with the layer `id`) and never hides it for you.
- `--fit contain|cover|stretch`: `contain` (default) keeps the ratio and leaves the rest transparent.
- `--width N`: resizes the output, ratio kept.
- `--stored-pixels`: draws smart objects from the pixels Photoshop stored, not from their content.

Layers that share one source change together. The report lists them under `replacements[].affectedLayers`.

### `calque verify <psd> [--json]`

Measures how close the render is to what Photoshop stored in the file, and ends with a verdict: whether the document reaches 40 dB and how many smart objects reach 33 dB. See [Fidelity](#fidelity). With `--json`, each smart object and the document carry `passed` (`null` when nothing was compared) and PSNR values are capped at 100 (identical).

## MCP server

`calque mcp` serves the same operations to an agent over stdio.

```sh
claude mcp add calque -- calque mcp
# From a clone, before the npm release:
claude mcp add calque -- node /path/to/calque/dist/cli.js mcp
```

| Tool                     | What it does                                                                 |
| ------------------------ | ---------------------------------------------------------------------------- |
| `open_document`          | Opens a PSD. Returns an `id`, the report and a preview.                       |
| `replace_smart_object`   | Replaces a smart object with `svg` (text) or `source` (path or `#rrggbb`).    |
| `set_layer_visibility`   | Shows or hides any layer or group (for example a covering layer).            |
| `export_image`           | Writes the render to a PNG or JPEG file, optionally resized. Refuses a `.psd` path. |
| `close_document`         | Frees a document.                                                            |

Every tool but `close_document` returns the JSON report and a PNG preview of at most 1024 px on its longest side. Only `open_document` includes the `layers` tree: take layer ids from it. Documents live in memory for the session. The PSD file is never modified.

The intended loop for an agent:

1. `open_document`, then read `smartObjects[].contentWidth` and `contentHeight` and the `warnings`.
2. Hide a covering layer if the warnings name one.
3. Draw the SVG with a `viewBox` of `0 0 contentWidth contentHeight`, then `replace_smart_object`.
4. Look at the preview, adjust, then `export_image`.

## The report

`calque inspect --json`, `calque render` (which adds `file`) and every MCP tool (which add `id`, and `file` for `export_image`) return the same report, except that MCP tools other than `open_document` leave out `layers`:

| Key            | Content                                                                                              |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| `document`     | `width`, `height`                                                                                    |
| `layers`       | The layer tree, top to bottom: `id`, `name`, `type`, `visible`, `bbox`, `children`                   |
| `smartObjects` | `selector`, `id`, `visible`, `quad`, `contentWidth`, `contentHeight`, `warp`, `filters`, `replaceable`, `reason` (when not replaceable), `sharedWith`, `averageColor` (when rendered) |
| `fills`        | Solid color fill layers: `id`, `name`, `color`                                                       |
| `replacements` | The replacements made so far, with the layers they changed                                           |
| `warnings`     | See [Warnings](#warnings)                                                                            |

Any layer can be targeted with `id:<id>`, for example to hide the layer a `cover` warning names.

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
| Cylinder warp                                                               | Not re-rendered, same handling. See Adobe patent US 12307626 B2        |
| Other adjustments, layer effects, gradient and pattern fills, other smart filters | Not supported: ignored, with a warning                        |
| Text layers                                                                 | Not supported: stored pixels used, with a warning                   |
| CMYK, Lab, 16 and 32-bit documents                                          | Not supported: warning                                              |

### Warnings

Each warning has a `code` (its category), a `level`, a `feature` and, when it is about a layer, a `layerId`. Its `message` reads `<level>: <feature> on "<layer>" (<detail>)`.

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
| `warp`         | Preset and cylinder warps, unusable meshes (stored), quilt slices             |
| `filter`       | Smart filters: unknown ones, unusable quads, a missing displacement map (stored), filter masks and displace options (approximate) |
| `smart-object` | A smart object content that cannot be read (stored)                           |
| `embedded`     | A warning from a PSD embedded in a smart object, with its own level           |
| `source`       | What a replacement source loses, for example SVG text                         |
| `cover`        | A top layer that hides the document (notice). `layerId` names it              |

`calque verify` lists the `unsupported` and `approximate` features of a file. Stored pixels are Photoshop's own render: they are not counted as missing.

Colors are blended in the encoded sRGB space, as Photoshop does, in 8 bits. Fonts: SVG text is not drawn (system fonts are off so that a render does not depend on the machine): convert text to paths.

## Fidelity

There is no Photoshop here, but every PSD already holds Photoshop's own result. `calque verify` uses it as an oracle:

- **Layer oracle**: the pixels Photoshop stored for a smart object are its rendering of the content. calque recomputes the layer from the content and compares.
- **Document oracle**: the flattened preview stored in the file is Photoshop's composite. calque recomposes the layers and compares.

The measure is a PSNR in dB, with the maximum error beside it. The headline figure is taken at 1/4 resolution (a 4x4 average on both sides) and, for layers, over what is visible once the layer and group masks apply. Why: Photoshop's resampler places pixels with a sub-pixel phase that calque does not copy. A quarter pixel of phase costs about 11 dB at full resolution, which says nothing about the placement. At 1/4, a quad that is off by 2 px falls to about 30 dB and a sub-pixel phase difference stays above 33 dB. So 33 dB at 1/4 means "placed where Photoshop placed it", not "identical pixels". The raw PSNR is kept in the output for those who want it.

Every constant tuned against these measures, with the figure it reached and what stays unexplained, is in [docs/fidelity.md](docs/fidelity.md). The mesh warp semantics (control points in content space, bicubic Bezier patches, a homography onto the placement quad) follow the warp notes of Patchy (MIT), which were validated against Photoshop.

Two limits to know:

- The document oracle only works for files whose stored preview shows the mock-up. Many mock-ups store a preview of their instruction layer, or a blank page: `verify` says so and compares nothing.
- Features marked "approximated" in the table can pass or fail the bar. `verify` lists the unsupported and approximate features of each file.

## Development

```sh
pnpm check
```

Tests build synthetic PSD files in a temporary directory. No PSD file is committed.

To run `verify` on a folder of PSD files you own, set `CALQUE_CORPUS`:

```sh
CALQUE_CORPUS=/path/to/psd-folder pnpm corpus
```

## License

MIT, see `LICENSE`. Dependencies keep their own licenses: [`@resvg/resvg-js`](https://github.com/yisibl/resvg-js) (SVG rendering) is MPL-2.0, `@modelcontextprotocol/server` is Apache-2.0, `ag-psd` is MIT, `sharp` is Apache-2.0.
