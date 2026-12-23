Part of Violette ADE — see the [root README](../../README.md) for upstream attribution.

# `@violette/automation-api`

Canonical local Automation API (`1.1`) client, protocol types and the
`violette-automation` CLI for the Violette ADE backend. The API is a local-only
named pipe (Windows) or Unix socket with a per-state-dir capability token; no
TCP listener is opened. It supports read-only diagnostics by default and a
gated E2E control profile.

See [`docs/integration/AUTOMATION_API.md`](../../docs/integration/AUTOMATION_API.md).

## Commands

```bash
npm run -w @violette/automation-api build
npm run -w @violette/automation-api typecheck
```
