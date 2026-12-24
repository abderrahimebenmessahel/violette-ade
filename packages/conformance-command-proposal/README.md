# Throwaway probes for the 2.1.0 command-tool proposal

This directory is an adversarial-review artifact, not a package and not
production code.

Run from the repository root:

```bash
node packages/conformance-command-proposal/probe.mjs
```

The probe copies the frozen 2.0.0 schemas from
`packages/contracts/schemas/v2/` and the draft 2.1.0 schemas from
`docs/contracts/proposals/v2.1/` into a temporary sibling mirror (`v2/` and
`v2.1/`) so relative references resolve exactly as they will under
`packages/contracts/schemas/`. It strict-compiles all ten schemas with the Ajv
8.17.1 copy already installed in `packages/conformance/node_modules/ajv`
(`Ajv2020`, `AllErrors`, `strict: true`), checks the v2.1 `index.json` metadata,
and runs 54 boundary assertions over version separation, command
proposal/result separation, event-payload exactness, single-line command
validation, runtime-scoped events, versions/provenance, mixed-version Canon
snapshots and rows, and command argument bounds. The renamed identifiers are
exercised directly (`$defs/violetteError`, `kind: "violette.tool-proposal"`,
and titles `Violette ADE ...`).

Result on the renamed `docs/agent-command-v2.1` tree: **54 passed / 0 failed**,
`strictCompile: true`, index metadata `contractVersion: "2.1.0"`,
`rpcProtocolVersion: "2.0"`, `canonVersion: "2.0.0"`, 4 tools, 3 mutating tools,
31 event types, 7 command types. Evidence is recorded in
[`docs/decisions/COMMAND_DESIGN_REMEDIATION.md`](../../docs/decisions/COMMAND_DESIGN_REMEDIATION.md).

The probe reads only schemas and temporary copies; it never modifies a product
or frozen file.
