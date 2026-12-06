# psd-compose

Headless PSD editor for agents: a CLI over the `Document` operations.

## Language

- All code, docs, comments and commits are in English.

## Layout

- `src/psd/`: ag-psd reading and the normalized layer model.
- `src/composite/`: the compositor. `src/smart-object/`: smart object rendering and smart filters.
- `src/document.ts`: the operations API that `src/cli.ts` exposes.
- `scripts/corpus.ts`: runs the CLI logic over `$PSD_COMPOSE_CORPUS` (real PSD files, never committed).
- `test/fixtures/`: synthetic PSD files generated with `writePsd`.

## Conventions

- No binary fixtures. No third-party PSD in the repo or in tests.
- Layers are listed top to bottom (panel order). ag-psd lists them bottom to top.
- Unsupported PSD features produce a named warning, never a silent skip.
- A cylinder warp is one projection lattice: no adjacent patches across the width, no zero-width patch, nothing drawn behind the silhouette. The vertical Bezier cage of each column stays. See `docs/fidelity.md`.
- ag-psd in Node has no canvas: read with `useImageData: true` and `skipThumbnail: true`, and import `src/psd/ag-runtime.ts` before using ag-psd (pixel reads fail without it).

## Check

- `pnpm check`: format, typecheck, lint and tests.
