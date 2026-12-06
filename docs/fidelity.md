# Fidelity rules and their measurements

Photoshop is closed and psd-compose has no copy of it. Every constant below was set against the pixels Photoshop stored in real mock-ups (see [Fidelity](../README.md#fidelity) for the oracles). The corpus is 40 free mock-ups that are not in this repository, so the figures can be checked only on files you own: run `PSD_COMPOSE_CORPUS=/path/to/psd-folder pnpm corpus`.

Reading the figures:

- Layer figures are PSNR in dB at 1/4 resolution, over what is visible once the layer and group masks apply. The bar is 33 dB (`LAYER_PSNR_MIN` in `src/verify.ts`).
- At full resolution, a quarter pixel of sub-pixel phase costs about 11 dB. A quad that is off by 2 px falls to at most 29.7 dB at 1/4, so 33 dB at 1/4 catches a real misplacement and forgives resampling phase.
- "Not measured" means no figure was recorded, not that the value is arbitrary.

## Smart object rendering

### Mip level bias (`LOD_BIAS`, `src/smart-object/draw.ts`)

- Rule: the mip level of a triangle is `log2(texels per pixel) - 0.5`, never below 0.
- Why: a plain trilinear level is blurrier than Photoshop's reduction. The bias sharpens it.
- Measure: -0.5 gave the best match to the stored pixels over the corpus. The dB gain against a bias of 0 was not recorded.
- Residual: none identified. Photoshop's resampler has a sub-pixel phase that psd-compose does not copy, which is why the oracle works at 1/4.

### Lattice steps (`PERSPECTIVE_DIVISIONS` and `WARP_DIVISIONS`, `src/smart-object/render.ts`)

- Rule: a mesh with no deformation (identity grid) is sent through one homography of the whole surface, tessellated in 64 steps per patch. A deformed mesh sends its control points through the homography, then draws the Bezier patches in document space, 8 steps per patch.
- Why: the two cases do not agree on how Photoshop places a deformed mesh. A single homography of the surface is exact for a plain perspective. For a warped mesh, the control points are the ones Photoshop moves.
- Measure: on the 4 deformed meshes of the corpus the 8-step lattice is exact on 2 and within 0.5 px on the other 2.
- Residual: one mesh layer, in one mock-up, stays off by 0.25 to 0.75 px and falls under the 33 dB bar (26.3 dB visible at 1/4, 21.1 raw). Over the 7 mesh layers the median is 35.6 dB. The cause was not found. It is one of the two kinds of layer `pnpm corpus` lists below the bar. The other is the cylinder warp.

### Corner order and mesh semantics

- Rule: the mesh points are in content space, on a (4+3n) by (4+3m) grid of bicubic Bezier patches with shared edges. A homography sends the hull of the control points to the `nonAffineTransform` quad, in the order top left, top right, bottom right, bottom left.
- Source: the semantics come from the warp notes of Patchy (MIT), validated there against Photoshop. psd-compose takes that order and the oracle confirmed it. The order PhotoshopAPI describes was not needed.

### Cylinder warp

- Rule: a cylinder is drawn as one lattice of 128 by 64 steps, with a warning `approximate: cylinder warp`.
  - Across, each column of the visible content is placed by the projection of a cylinder seen from a distance. The content covers the front half-turn. The part past the silhouette is not drawn: a third of the content at distance 0, about 2% at 0.9.
  - Down, each column is a cubic Bezier whose control points are four projected points. It is the same cage rule as the deformed meshes above.
  - The surface is one piece: no adjacent patches, no patch of zero width.
  - Values that are not usable (not 7 finite numbers, or a box or a distance out of range) keep the stored pixels, with a `stored` warning.
- Source: the 7 values are `left, bottom, right, top, top depth, bottom depth, distance`, in content space with y down. Their meaning comes from the warp notes of Patchy (MIT), and the oracle confirmed it.
- Why a lattice with a cage: the cage is what brings the vertical error from 29 px to 1 or 2 px. The two simpler forms measured below, a pure projection and a single Bezier patch, lose 9 to 14 dB against it.
- Measure: the cylinder row of `pnpm corpus` has 8 layers. They reach 22.9 to 25.9 dB visible at 1/4 (median 25.7 dB), all 8 below the 33 dB bar. Without the masks, at 1/4, they reach 22.9 to 26.7 dB. Raw, they reach 18.5 to 21.9 dB. Measured without masks at 1/4 on the same layers:
  - pure projection with no cage: about 12.5 dB (29 px of vertical gap);
  - a single Bezier patch: 16.0 to 17.6 dB.
- Residual: 1 to 2 px on every cylinder. These 8 layers and the mesh layer above are the only ones `pnpm corpus` lists below the bar.
- Not done, on purpose: patches adjacent across the width, a patch of zero width at each edge, and content laid behind the silhouette. These are among the elements that claims 1, 10 and 19 require together of Adobe patent US 12307626 B2 (granted 20 May 2025), which describe wrapping an image on a cylinder with "a set of adjacent warping patches" that include a zero-width patch at each side edge. The lattice determines a silhouette, but has none of these three. Do not close the residual by rebuilding those patches. This is a description of what psd-compose does, not legal advice.

## Smart filters

### Gaussian blur radius (`src/smart-object/filters.ts`, `src/raster/blur.ts`)

- Rule: Photoshop's radius is the standard deviation (sigma = radius). The blur is three successive box blurs whose combined variance is that of a Gaussian.
- Measure: taking sigma as half the radius loses 25 dB against the stored pixels. The dB reached with sigma = radius was not recorded.
- Residual: the box approximation was not compared with an exact Gaussian. Not measured.

### Displace range (`src/smart-object/filters.ts`)

- Rule: the map is stretched over the canvas. A value of 128 leaves a pixel in place. A scale of 100% moves a pixel by up to 128 px, the red channel horizontally and the green one vertically. The layer is drawn that far outside the canvas so the filter has pixels to read.
- Measure: a map stretched over the layer instead of the canvas loses 6 dB against the stored pixels.
- Residual: tiling (`displacementMap: "tile"`) and wrap around are ignored, with an `approximate` warning. Not measured. A map that is not in the file comes from `--displacement-map`. Without it the layer keeps its stored pixels, with a warning.

### Perspective warp: notches (`NOTCH_ANGLE`, `src/smart-object/filters.ts`)

- Rule: a vertex with exactly two free edges, from two different quads, where the corner is under 135 degrees in the source, gets a filling triangle drawn last, from (vertex, a, b) to their warped positions.
- Why 135: wider corners are the offset ends of a straight outline. Two free edges can be a few pixels out of line, and without the angle limit a large triangle is thrown out of the quads.
- Measure: with the notch triangles, the 11 layers with a perspective warp reach 38.4 dB at the least (median 50.5) visible at 1/4. One was at 29.5 dB without them. The limit itself was not tuned: 135 is a value that separates the notches of the corpus from the offset ends. Not measured finer.

### Perspective warp: coverage (`PERSPECTIVE_COVERAGE`, `src/psd/read.ts`)

- Rule: when the source quads cover less than 99% of the placement quad, the reader warns `approximate: perspective warp outside its quads`. Outside the quads and the notch triangles, nothing is drawn.
- Why 99%: the warning is about a visible gap, not rounding. The value was not tuned. Not measured.
- Residual: Photoshop fills the area outside the quads with a smooth, tessellated surface. Raw PSNR on the 7 layers that need it is 16.6 to 20 dB. Eight models of that fill were tried and rejected, so do not look for it again without new evidence. It does not show in the render here: the document's group masks hide 99 to 100% of that area, which is why the visible measure passes.

## Masks

### Mask feather (`feather`, `src/composite/mask.ts`)

- Rule: the feather is a gaussian blur approximated by three box blurs, with sigma = radius / 2.
- Measure: not measured. No oracle was set up for it, so the ratio is an estimate. The reader warns `approximate: mask feather` whenever one is read.
- Residual: unknown.

## Layer effects

### Bevel and emboss (`src/composite/bevel.ts`, `src/raster/relief.ts`)

- Rule: the layer's alpha is cut at 0.5 and an exact Euclidean distance to its edge is taken on both sides. A height rises from that distance, `t = clamp((distance - 0.5) / size)` (the edge lies half a pixel from the first pixel on either side):
  - inner bevel: `t` inside, 0 outside;
  - outer bevel: 1 inside, `1 - t` outside;
  - emboss: half of `size` on each side of the edge, 0.5 at the edge;
  - pillow emboss: the inner bevel inside, and outside a rise from the edge over `size`;
  - direction down: the slopes are reversed.
- Technique: smooth shapes `t` as `sin(t * pi / 2)` then blurs the heights with sigma `size / 4`. Chisel hard keeps `t` linear. Chisel soft is drawn as chisel hard.
- Shading: the normal is `(-dh/dx * k, -dh/dy * k, 1)` normalized, with `k = size * depth / 100`. The light is `(cos a cos t, -cos a sin t, sin a)`, y down, `t` the angle and `a` the altitude, the document's global light when the effect uses it. With `s` the normal times the light and `flat = sin a`, the highlight is `(s - flat) / (1 - flat)` and the shadow `(flat - s) / flat`, both clamped to 0..1, so flat ground gets neither. Soften blurs both with sigma = soften.
- Drawing: highlight then shadow, each in its color, blend mode and opacity, over the layer, under its mask and opacity but not its fill opacity. An inner bevel is multiplied by the layer's alpha, an outer one by its complement. A clipping base draws its bevel over its clipped layers when they blend as a group.
- Why: Photoshop does not document its bevel. This is a common height-and-light model of one, written from that description.
- Measure: not measured. No PSD with a bevel was compared with Photoshop's pixels. Every bevel gets an `approximate: bevel and emboss` warning, and a second one names what is ignored: chisel soft, a gloss contour that is not linear, the shape contour, the texture.
- Residual: unknown. Stroke emboss is not drawn (the stroke is not), with an `unsupported` warning, and neither is the bevel of a group, of an adjustment layer, or of a fill layer without pixels (a fill recolored by a replacement): the relief is built from the layer's own pixels.
