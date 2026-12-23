Part of Violette ADE — see the [root README](../../README.md) for upstream attribution.

# `@violette/mcp-adapter`

Thin MCP stdio adapter (`violette-mcp`) over `@violette/automation-api`. The
default `--profile read-only` exposes diagnostics tools only; `--profile e2e`
additionally exposes gated control tools and requires a connected app running
the E2E automation profile. The adapter reads its capability token from the
local state directory; it accepts no `--token` option and opens no TCP listener.

See [`docs/integration/MCP_ADAPTER.md`](../../docs/integration/MCP_ADAPTER.md) and
[`DEPENDENCY_LICENSE_INVENTORY.md`](DEPENDENCY_LICENSE_INVENTORY.md).

## Commands

```bash
npm run -w @violette/mcp-adapter build
npm run -w @violette/mcp-adapter typecheck
node packages/mcp-adapter/dist/bin.js --help
```
