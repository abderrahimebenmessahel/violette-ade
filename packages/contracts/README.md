Part of Violette ADE — see the [root README](../../README.md) for upstream attribution.

# @violette/contracts

Versioned runtime contracts for the Violette ADE walking skeleton.

- `src/` — TypeScript types and pure helpers (envelopes, events, commands, state
  machines, Canon row/frame hashing, budget estimation, JSON-RPC framing, agent/tool-loop
  types).
- `schemas/v2/` — JSON Schema 2020-12 documents for contract `2.0.0` (commands,
  events, ports, errors, shared definitions, and `index.json`). Frozen, never edited.
- `schemas/v2.1/` — JSON Schema 2020-12 documents for additive contract `2.1.0`
  (command tool), frozen from `docs/contracts/proposals/v2.1/` unchanged.
- `schemas/v1/` — retained untouched as historical evidence of what the v1 adversarial
  review examined. Nothing in v2/v2.1 reads it.
- Contract versions: `2.0.0` (legacy frozen; see
  [CONTRACTS_FREEZE_V2.md](../../docs/decisions/CONTRACTS_FREEZE_V2.md)) and
  `2.1.0` (frozen; see
  [CONTRACTS_FREEZE_V2_1.md](../../docs/contracts/CONTRACTS_FREEZE_V2_1.md) and
  [CONTRACTS_2_1_0.md](../../docs/contracts/CONTRACTS_2_1_0.md)).

No imports from Theia, Polycode, or the vendor reference tree are permitted in this
package. `npm run typecheck` enforces type soundness; the conformance package runs the
security source guard over this tree.

## Source-only package

The entry point is TypeScript source (`./src/index.ts`) and the package expects
`node >= 22.24.0` type stripping. There is no build step in the contract pack; a
production distribution can compile it or consume it through a bundler.

## Hashing and framing

All hashed structured values use `canonicalJson` from `src/canonical-json.ts`: sorted
keys, no whitespace, plain objects/arrays, and safe integers only. Canon rows hash
`{canonVersion, branchId, rowIndex, prevRowHash, envelope}`; `canonRef` contains only
position, never its own row hash.

Each Canon row is stored in a length-prefixed, payload-digest, commit-marked frame
(`src/canon-frame.ts`). A torn final frame is detectable; only that frame is repairable,
and only through the human repair flow.

See [`docs/contracts/CONTRACTS.md`](../../docs/contracts/CONTRACTS.md) and the
[implementation guide](../../docs/contracts/IMPLEMENTATION_GUIDE.md).
