Part of Violette ADE — see the [root README](../../README.md) for upstream attribution.

# @violette/runtime-host

Out-of-process Violette ADE runtime host (A3). Owns the sidecar process entry, the
JSON-RPC 2.0 stdio boundary, the durable publish-after-fsync transport with
bounded subscriber queues, run hosting, and shutdown/restart orchestration.

The frozen ports and envelopes are imported from `@violette/contracts` 2.0.0 and
are not redefined here.

## Build

```
npm install --ignore-scripts
npm run build
```

`dist/` is self-contained JavaScript: the frozen contracts source is compiled
into `dist/node_modules/@violette/contracts`, so the sidecar runs on a stock Node
and on Electron's embedded Node (`ELECTRON_RUN_AS_NODE=1`) without TypeScript
type stripping. `dist/` is git-ignored.

## Sidecar invocation

```
node dist/bin/sidecar.js \
  --storage-root <absolute> \
  --project <slug> --task <slug> [--branch main] \
  --composition <absolute path or bare module specifier> \
  [--canon-dir <absolute>] [--blob-dir <absolute>] [--project-root <absolute>] \
  [--repair-decision <id>] [--unlock-decision <id>] \
  [--provider '<json>'] [--max-frame-bytes N] [--subscription-queue N]
```

The composition module must export `createRuntimeComposition(config)`.
`composeRuntime(factories)` is the single wiring module; concrete A1/A2/A4
factories are injected by the integration module. See
`docs/implementation/A3_RUNTIME_HOST.md`.

No secret values are accepted on the command line. `--provider` carries a
`SecretRef` handle at most, and the spawned sidecar has no credential boundary,
so an `http` provider fails closed with `PROVIDER_CONFIG_REQUIRED`.

## Tests

```
npm test                         # build + unit + real child-process e2e
VIOLETTE_ELECTRON_BIN=<electron> npm test   # also runs the embedded-Node check
```
