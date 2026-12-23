Part of Violette ADE — see the [root README](../../README.md) for upstream attribution.

# `@violette/skeleton-composition`

The real A1–A4 walking-skeleton composition: `@violette/runtime-core`,
`@violette/canon`/`compile`/`blob-store`, `@violette/runtime-host` and
`@violette/execution`/`review` wired into one runtime, plus the A6 conformance
target (`./a6`). It contains no frozen reference fakes and refuses a fake
provider in the normal product build; the deterministic E2E provider exists only
in the separately built `dist-e2e` artifact.

See [`docs/integration/RUNTIME_COMPOSITION.md`](../../docs/integration/RUNTIME_COMPOSITION.md).

## Commands

```bash
npm run -w @violette/skeleton-composition build
npm run -w @violette/skeleton-composition typecheck
npm run -w @violette/skeleton-composition test
```
