Part of Violette ADE — see the [root README](../../README.md) for upstream attribution.

# `@violette/runtime-core`

A1 runtime core for contract `2.0.0`: run/tool lifecycle state machine, agent
loop, provider port and OpenAI-compatible provider adapter, cancellation,
bounded provider tool-call batches, and ephemeral stream frames. The package is
pure relative to `@violette/contracts` and has no Theia, Electron, Node-RPC or
reference-implementation imports.

See [`docs/implementation/A1_RUNTIME_CORE.md`](../../docs/implementation/A1_RUNTIME_CORE.md),
[`docs/integration/REAL_PROVIDER.md`](../../docs/integration/REAL_PROVIDER.md) and
[`docs/integration/PROVIDER_TOOL_BATCHES.md`](../../docs/integration/PROVIDER_TOOL_BATCHES.md).

## Commands

```bash
npm run -w @violette/runtime-core build
npm run -w @violette/runtime-core typecheck
npm run -w @violette/runtime-core test
```
