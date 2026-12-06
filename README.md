# psd-compose

Headless PSD editor for agents. Replace a smart object in a mock-up with an SVG logo, get a realistic image back, with measures that tell you how far to trust it.

- No Photoshop, no network, no canvas: a TypeScript compositor on top of [ag-psd](https://github.com/Agamnentzar/ag-psd).
- Operations, not scripts: open a PSD, replace a smart object, recolor a fill layer, hide a layer, export.
- Every run can print a JSON report (layers, smart object sizes, colors, warnings). The image is written to a file.
- What the engine cannot draw is named in a warning. Nothing is skipped silently.

## Install

```sh
npm install -g @mlt-a/psd-compose
psd-compose -i mockup.psd
```

Requires Node 22.18 or later.

From a clone:

```sh
pnpm install
pnpm build
node dist/cli.js -i mockup.psd
```

## Usage

One command, no subcommand. Like `ffmpeg`, the options choose what happens.

```sh
psd-compose -i mockup.psd                      # describe the file
psd-compose -i mockup.psd -o out.png --replace "Design=logo.svg" --width 2000
psd-compose -i mockup.psd --verify             # compare with the preview stored in the file
```

### Describe: `psd-compose -i <psd> [--json]`

Lists the layer tree, top to bottom as in the Photoshop layers panel: blend mode, opacity, masks, clipping, and for each smart object its [selector](#selectors), placement quad, content size, warp, filters and the layers that share its source. Warnings name every feature the engine does not render.

`--json` prints the [report](#the-report), without a render (so no `averageColor`).

### Selectors

`--replace` and `--hide` name a layer with a selector:

- `id:<n>`: any layer, by its `id` in the report.
- A name: any layer with that name.
- `name#n`: the n-th smart object with a duplicated name, in panel order. Only smart objects get one.

A name shared by several layers is an error that lists them, with one exception. In `--replace`, a name shared by several smart objects targets the visible ones. A layer is visible when it and its parent groups are. Mock-ups often hold a hidden `Design#1` and a visible `Design#2`, or two visible `Screen` layers. If none is visible, it is an error: pick one with `name#n` or `id:<n>`.

`--replace` looks for a smart object first, then a fill layer. A name shared by both goes to the smart object: use `id:<n>` for the fill layer. An unknown selector lists the smart objects and the fill layers.

### Render: `psd-compose -i <psd> -o <file> [options]`

Composes the document and writes a PNG (or a JPEG for a `.jpg` path, quality 92 unless `--quality` says otherwise, no chroma subsampling so that fine dark lines stay sharp). Without `--json`, it prints `wrote out.png (1600x1200)`, a line such as `replaced "Design": 2 layers (1 hidden)` for each replacement that reaches a hidden layer, and the warnings. With `--json`, it prints the report, with `file`.

```sh
psd-compose -i mockup.psd -o out.png \
  --hide "Delete this layer" \
  --replace "Design=logo.svg" --fit contain --width 2000
```

- `--replace "<layer>=<source>"`: repeatable. A smart object takes the source below; a fill layer takes only a `#rrggbb` color. A source is a path to an SVG, PNG or JPEG file, SVG text, or a `#rrggbb` color. It is drawn at the size of the smart object content (`contentWidth` x `contentHeight` in the report), then placed through the same perspective or mesh as the original. An SVG placed larger than its content is drawn at a whole multiple of that size, two pixels or more per document pixel of its placement (4096 px per side at most).
- `--replace "<fill layer>=#rrggbb"`: recolors a solid color fill layer. The stored pixels are ignored: the layer is drawn from the new color, with its mask, fill opacity, clipping and blend mode. A file or SVG text is refused, and so is a gradient or pattern fill (exit 1).
- `--embroider "<layer>[@thread=<px>,angle=<deg>]"`: repeatable. Turns the content of a smart object into an embroidered logo: its colors are modulated by rows of stitches laid in bricks, its shape is domed by a light from the upper left, and a short shadow falls to the lower right. The shape of the logo is kept. `thread` is the width of a thread in document pixels (default 2), so the stitching keeps its scale whatever the size of the content; `angle` is the direction of the threads in degrees (default 45). The options are the text after the last `@` when it starts with `thread=` or `angle=`. It works on the content the file holds or the one a `--replace` put there, before the perspective and any `--displace`. Layers that share a source share the stitching, scaled by the first one that matches. The shadow stays inside the content: give a logo that touches the content edges some margin (a placement `w=` under 1) to keep it. `--match-color` keeps the stitching on each color it tries. A second `--embroider` on the same source stitches over the first. Refused (exit 1) when the smart object cannot be recomputed, as for `--replace`.
- `--displace "<layer>=<source layer>[@scale=<n>,blur=<px>]"`: repeatable. Makes a smart object follow the folds of another layer, for example the fabric under a logo. The source layer is drawn alone (its own masks, normal mode, full opacity), hidden or not, and its luminance becomes a displacement map: where it is brighter than its mean under the smart object, the content is read further right and down, where it is darker, further left and up. A flat source moves nothing. Outside the source the map is neutral. `scale` is in percent as in the displace filter (100 moves up to 128 px, default 10), `blur` is the deviation in px of a Gaussian blur of the map (default 2). The options are the text after the last `@` when it starts with `scale=` or `blur=`. The displacement comes after the smart filters of the file, and a later `--replace` of the same layer keeps it. The target is a smart object; the source is any layer (a name or `id:<n>`) and must cover the smart object somewhere (exit 1 if not).
- `--hide <layer>`: repeatable. Hides any layer, group or not.
- `--hide-covers`: hides the opaque instruction layers on top. See below.
- `--fit contain|cover|stretch`: `contain` (default) keeps the ratio and leaves the rest transparent.
- `--width N`: resizes the output, ratio kept.
- `--match-color`: a color placed through a blend mode does not come out as given (a `linear burn` layer over a photo shifts it). With this flag, every `--replace` whose value is a `#rrggbb` color becomes a target: the source color is adjusted until the composed average color of that layer (the `composedAverageColor` below: the mean of the render weighted by where the layer shows) equals the target, measured only on the pixels its color reaches: those that change between the first source and a probe source, so what an opaque layer drawn above hides does not count. It does not make each pixel equal the target: on a textured base only the mean matches. A name that targets several layers is measured on the visible ones together. Cost: one render of the rows the layer covers per try, plus one for the probe on the first try, up to 6 tries (usually 2 to 4), after the other replacements. Text output adds `matched "Design": source #fceacb gives #e9dcc3 (target #e9dcc3)`; the matching `replacements[]` entry gets `matched: { source, composed }`, both `#rrggbb`. A target that no source reaches (a channel stuck at 0 or 255) keeps the closest color and adds a `notice` warning (`code: "match-color"`) that names the target and the color reached. Needs a color `--replace` and `-o`.
- `--quality N`: JPEG quality, an integer from 1 to 100 (default 92). Only for a `.jpg` output.
- `--strict`: exits 1 when a warning of level `unsupported` remains. The warnings are still printed. It also applies when describing and to `--verify`.
- `--stored-pixels`: draws smart objects from the pixels Photoshop stored, not from their content.
- `--displacement-map <file>`: the map of a displace filter, when the PSD does not carry it.

Many mock-ups carry an opaque instruction layer on top ("Delete this layer"). The report warns (`code: "cover"`, with the layer `id`) and never hides it unless you ask. `--hide-covers` hides every layer a `cover` warning names. It repeats until none is left: hiding one instruction layer can uncover another. A smart object or a fill layer is never hidden: it is what `--replace` targets, and its warning stays.

`--hide-covers` applies first, then all `--hide`, then the `--replace` in command-line order, then the `--embroider`, then the `--displace`. Layers that share one source change together. The report lists them, with every layer a bare name matched, in one `replacements[]` entry under `affectedLayers`. A recolor lists the fill layer as `id:<n>`.

`--replace`, `--embroider`, `--displace`, `--hide`, `--hide-covers`, `--match-color`, `--fit`, `--width` and `--quality` without `-o` are usage errors: they would do nothing. With `--verify` they are usage errors too: it compares against the stored preview.

### Verify: `psd-compose -i <psd> --verify [--json]`

Measures how close the render is to what Photoshop stored in the file, and ends with a verdict: whether the document reaches 40 dB and how many smart objects reach 33 dB. See [Fidelity](#fidelity). With `--json`, each smart object and the document carry `passed` (`null` when nothing was compared) and PSNR values are capped at 100 (identical). `--verify` and `-o` cannot be combined. `--stored-pixels` and `--displacement-map` apply here too.

### Exit codes

- `0`: success. A fidelity verdict that fails does not change it.
- `1`: runtime error (unreadable file, ambiguous selector, refused replacement or recolor), or an `unsupported` warning with `--strict`.
- `2`: usage error. The message and the usage go to stderr.

## For agents

Read the JSON on stdout, then open the PNG. The cycle:

1. Describe the file: `psd-compose -i mockup.psd --json`.
2. Read `smartObjects[]`: `selector`, `contentWidth` x `contentHeight` (draw the logo with that aspect ratio) and `replaceable` (`reason` says why not).
3. Read `warnings[]`. A `cover` warning names a layer that hides the mock-up: add `--hide-covers`.
4. Render: `psd-compose -i mockup.psd --hide-covers --replace "Design=logo.svg" -o out.png --json`. One `--replace` covers every visible copy (see [Selectors](#selectors)).
5. To recolor a solid color fill layer, read `fills[]` and add `--replace "Background color=#e8d8c0"`.
6. Open `out.png`. Check `replacements[].affectedLayers` and the remaining warnings.

### Compose the artwork

To put one logo at a position and size, add a placement to the `--replace` value:

```sh
psd-compose -i tshirt.psd -o out.png \
  --replace "Design=logo.svg@0.64,0.27,w=0.12" \
  --replace "Tag=mono.svg@0.5,0.5,w=0.6,bg=#fbf5ea"
```

- `@x,y`: the center of the logo, relative to the content (0 to 1; a value outside puts the center outside).
- `w=`: the width of the logo, relative to the content width (greater than 0). Required. The height follows the ratio of the logo.
- `bg=#rrggbb`: optional, a background over the whole content. `w=` and `bg=` come in any order.
- The logo is an SVG, PNG or JPEG file. It is placed at the content size of each target, so layers that share a selector can have different sizes.
- The suffix is the text after the last `@`. When it is not a placement (no number and comma first), the whole value is a path: `me@home/logo.svg` works. A suffix that starts with a number and a comma but is not valid is an error.
- A color with a placement is an error, and so is `--fit` (the content has its own ratio).
- The API takes the same thing as `replace(selector, file, { placement: { x, y, width, background } })`. `parsePlacedSource` in `src/placement.ts` reads the suffix.

For several logos on one face, or any other drawing, write a wrapper SVG instead of composing a raster with another tool.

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
psd-compose -i mockup.psd -o out.png --replace "Design=wrapper.svg"
```

The wrapper already has the right ratio: use the default `--fit` or `--fit stretch`.

## The report

`psd-compose -i <psd> --json` and the render (`-o`, which adds `file`) return the same report:

| Key            | Content                                                                                              |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| `document`     | `width`, `height`                                                                                    |
| `layers`       | The layer tree, top to bottom: `id`, `name`, `type`, `visible`, `bbox`, `children`                   |
| `smartObjects` | `selector`, `id`, `visible`, `quad`, `contentWidth`, `contentHeight`, `warp`, `filters`, `replaceable`, `reason` (when not replaceable), `sharedWith`, `sourceSize`, `renderScale`, `averageColor` and `composedAverageColor` (when rendered) |
| `fills`        | Solid color fill layers: `id`, `name`, `color` (the new color after a recolor), `composedAverageColor` (when rendered) |
| `replacements` | The replacements and recolors made so far, with the layers they changed                              |
| `warnings`     | See [Warnings](#warnings)                                                                            |

Smart object and fill fields:

- `averageColor`: `#rrggbb`, the mean of the final render inside the quad, weighted by the render alpha. Absent when nothing is drawn there.
- `composedAverageColor`: `#rrggbb`, the mean of the final render weighted, per pixel, by where the layer shows: its alpha, its masks (pixel and vector, density and feather applied), its fill opacity, and the alpha of its clipping base when it is clipped, then the masks and clipping base of each group above it. Layer opacity and blend mode are not part of the weight. The mean is of what the final render shows there, so it includes what is drawn above the layer. Absent when the layer is hidden or shows nowhere.
- `sourceSize`: `{ width, height }`, the size in pixels of the raster the layer draws. After a replacement, the rasterized source (an SVG is drawn at a whole multiple of the content size when placed larger). Absent when the content is not decoded (describing without `-o`).
- `renderScale`: `sourceSize.width / contentWidth`. Above 1, the replacement is drawn finer than the content.

`file` (render only) holds `path`, `format`, `width`, `height` and `outputBytes`, the size of the written file.

A hidden covering layer stays in `layers` with `visible: false`, and its warning is gone.

## Supported PSD features

| Feature                                                                     | Status                                                              |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Pixel layers, groups (pass-through and isolated), opacity, fill opacity     | Supported                                                           |
| Blend modes (all separable and non-separable modes)                         | Supported. Dissolve is drawn as normal, with a warning              |
| Pixel masks (default color, density, feather), clipping                     | Supported. Feather is approximated, with a warning                  |
| Vector masks                                                                | Supported. Some path cases are approximated, with a warning         |
| Solid color fills, curves, levels, vibrance, photo filter, hue/saturation, color balance | Supported. Vibrance, photo filter, hue/saturation and color balance are approximations of Photoshop's, not exact |
| Pattern overlay                                                             | Supported. Scale and angle are approximated, with a warning         |
| Bevel and emboss                                                            | Approximated, with a warning: not measured against Photoshop. Stroke emboss and bevels on groups, adjustment layers and fill layers without pixels (a fill recolored by `--replace`) are not drawn, with an `unsupported` warning. See [docs/fidelity.md](docs/fidelity.md#bevel-and-emboss) |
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
| `adjustment`   | Vibrance, photo filter, hue/saturation and color balance (approximate) and adjustments other than curves and levels |
| `effect`       | Layer effects other than pattern overlay and bevel, pattern overlay limits, every bevel and its ignored options (approximate), stroke emboss |
| `mask`         | Pixel mask feather (approximate)                                              |
| `vector-mask`  | Even-odd fill, open paths, density and feather of vector masks                |
| `text`         | Text layers (stored)                                                          |
| `warp`         | Preset warps and unusable meshes or cylinder values (stored), cylinder warps and quilt slices (approximate) |
| `filter`       | Smart filters: unknown ones, unusable quads, a missing displacement map (stored), filter masks and displace options (approximate) |
| `smart-object` | A smart object content that cannot be read (stored)                           |
| `embedded`     | A warning from a PSD embedded in a smart object, with its own level           |
| `source`       | What a replacement source loses, for example SVG text                         |
| `cover`        | A top layer that hides the document (notice). `layerId` names it              |

`psd-compose --verify` lists the `unsupported` and `approximate` features of a file. Stored pixels are Photoshop's own render: they are not counted as missing.

Colors are blended in the encoded sRGB space, as Photoshop does, in 8 bits. Fonts: SVG text is not drawn (system fonts are off so that a render does not depend on the machine): convert text to paths.

## Fidelity

There is no Photoshop here, but every PSD already holds Photoshop's own result. `psd-compose --verify` uses it as an oracle:

- **Layer oracle**: the pixels Photoshop stored for a smart object are its rendering of the content. psd-compose recomputes the layer from the content and compares.
- **Document oracle**: the flattened preview stored in the file is Photoshop's composite. psd-compose recomposes the layers and compares.

The measure is a PSNR in dB, with the maximum error beside it. The headline figure is taken at 1/4 resolution (a 4x4 average on both sides) and, for layers, over what is visible once the layer and group masks apply. Why: Photoshop's resampler places pixels with a sub-pixel phase that psd-compose does not copy. A quarter pixel of phase costs about 11 dB at full resolution, which says nothing about the placement. At 1/4, a quad that is off by 2 px falls to about 30 dB and a sub-pixel phase difference stays above 33 dB. So 33 dB at 1/4 means "placed where Photoshop placed it", not "identical pixels". The raw PSNR is kept in the output for those who want it.

Every constant tuned against these measures, with the figure it reached and what stays unexplained, is in [docs/fidelity.md](docs/fidelity.md). The mesh warp semantics (control points in content space, bicubic Bezier patches, a homography onto the placement quad) follow the warp notes of Patchy (MIT), which were validated against Photoshop.

Two limits to know:

- The document oracle only works for files whose stored preview shows the mock-up. Many mock-ups store a preview of their instruction layer, or a blank page: `--verify` says so and compares nothing.
- Features marked "approximated" in the table can pass or fail the bar. `--verify` lists the unsupported and approximate features of each file.

## Development

```sh
pnpm check
```

Tests build synthetic PSD files in a temporary directory. No PSD file is committed.

To run `--verify` on a folder of PSD files you own, set `PSD_COMPOSE_CORPUS`:

```sh
PSD_COMPOSE_CORPUS=/path/to/psd-folder pnpm corpus
```

## License

MIT, see `LICENSE`. Dependencies keep their own licenses: [`@resvg/resvg-js`](https://github.com/yisibl/resvg-js) (SVG rendering) is MPL-2.0, `ag-psd` is MIT, `sharp` is Apache-2.0.
