# @novaade/contracts

Versioned runtime contracts for the NOVAADE walking skeleton.

- `src/` — TypeScript types and pure helpers (envelopes, events, commands, state
  machines, Canon row hashing, budget estimation, JSON-RPC framing).
- `schemas/v1/` — JSON Schema 2020-12 documents for commands, events, ports, errors,
  and shared definitions, plus an `index.json` manifest.
- Contract version: `1.0.0`.

No imports from Theia, Polycode, or the vendor reference tree are permitted in this
package. `npm run typecheck` enforces type soundness; the conformance package runs the
security source guard over this tree.

## Source-only package

The entry point is TypeScript source (`./src/index.ts`) and the package expects
`node >= 24` type stripping. There is no build step in the contract pack; a production
distribution can compile it or consume it through a bundler.

## Hashing

All hashed structured values use `canonicalJson` from `src/canonical-json.ts`: sorted
keys, no whitespace, plain objects/arrays, and safe integers only. Canon rows hash
`{canonVersion, branchId, rowIndex, prevRowHash, envelope}`; `canonRef` contains only
position, never its own row hash.

See [`docs/contracts/CONTRACTS.md`](../../docs/contracts/CONTRACTS.md).
