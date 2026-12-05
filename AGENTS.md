# calque

Headless PSD editor for agents: a CLI and an MCP server over the same `Document` operations.

## Language

- All code, docs, comments and commits are in English.

## Layout

- `src/psd/`: ag-psd reading and the normalized layer model.
- `src/composite/`: the compositor. `src/smart-object/`: smart object rendering and smart filters.
- `src/document.ts`: the operations API that `src/cli.ts` and `src/mcp.ts` expose.
- `scripts/corpus.ts`: runs the CLI logic over `$CALQUE_CORPUS` (real PSD files, never committed).
- `test/fixtures/`: synthetic PSD files generated with `writePsd`.

## Conventions

- No binary fixtures. No third-party PSD in the repo or in tests.
- Layers are listed top to bottom (panel order). ag-psd lists them bottom to top.
- Unsupported PSD features produce a named warning, never a silent skip.
- ag-psd in Node has no canvas: read with `useImageData: true` and `skipThumbnail: true`, and import `src/psd/ag-runtime.ts` before using ag-psd (pixel reads fail without it).

## Finition

- Vérifier : pnpm check
