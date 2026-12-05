# calque

Headless PSD editor for agents. CLI first, MCP server later.

## Language

- All code, docs, comments and commits are in English.

## Layout

- `src/psd/`: ag-psd reading and the normalized layer model. `selector.ts` holds smart object selectors.
- `src/report.ts`: JSON reports and their text rendering.
- `src/cli.ts`: the `calque` command.
- `scripts/corpus.ts`: runs the CLI logic over `$CALQUE_CORPUS` (real PSD files, never committed).
- `test/`: `node --test` on `.ts` sources. `test/fixtures/` generates synthetic PSD files with `writePsd`.

## Conventions

- pnpm, ESM, TypeScript strict with `erasableSyntaxOnly`. Imports use `.ts` extensions.
- oxlint and oxfmt, not ESLint or Prettier.
- No binary fixtures. No third-party PSD in the repo or in tests.
- Layers are listed top to bottom (panel order). ag-psd lists them bottom to top.
- Unsupported PSD features produce a named warning, never a silent skip.
- ag-psd in Node has no canvas: read with `useImageData: true` and `skipThumbnail: true`, and keep the `initializeCanvas` stub in `src/psd/read.ts` (pixel reads fail without it).

## Finition

- Vérifier : pnpm check
