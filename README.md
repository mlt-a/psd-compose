# calque

Headless PSD editor for agents. Replace a smart object in a mock-up with an SVG logo, then export an image.

Status: early. Only `calque inspect` exists so far. Rendering and replacement are planned.

## Install

```sh
pnpm install
pnpm build
node dist/cli.js inspect mockup.psd
```

Requires Node 22.18 or later.

## Commands

### `calque inspect <psd> [--json]`

Lists the layer tree, top to bottom, as in the Photoshop layers panel.

- Per layer: id, name, kind, bounds, visibility, blend mode, opacity, mask, clipping.
- Per smart object: a unique selector, the document-space quad, the content size, the warp style, smart filters and the other layers that share its source.
- Fill colors, adjustment types and enabled layer effects.
- Warnings for features the engine does not render (`unsupported: ...`).

A selector is the layer name, `name#n` (the n-th one in panel order) when the name is duplicated, or `id:<n>`.

## Development

```sh
pnpm check
```

Tests build synthetic PSD files in a temporary directory. No PSD file is committed.

To run `inspect` on a folder of real PSD files, set `CALQUE_CORPUS`:

```sh
CALQUE_CORPUS=/path/to/psd-folder pnpm corpus
```

## License

MIT
