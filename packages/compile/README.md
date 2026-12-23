Part of Violette ADE — see the [root README](../../README.md) for upstream attribution.

# `@violette/compile` — pure Compile 2.0.0

Pure, read-only packet assembly implementing `CompilePort`. Contract:
`docs/contracts/CONTRACTS.md` §13, `docs/contracts/IMPLEMENTATION_GUIDE.md` A5.

## Exports

```ts
new PureCompiler().compile(request: CompileRequest): CompileResult
```

## Guarantees

- No filesystem, network, clock, randomness, id generation, Canon append, or
  provider call. The source guard asserts this without importing the module.
- `request.compileId` is required; Compile never generates one.
- A snapshot must carry `verified: true` and a `snapshotDigest` matching its
  rows. The compiler recomputes the digest and rejects a mismatch
  (`COMPILE_UNVERIFIED_CANON`). The chain itself is verified by the runtime
  attestor (`CanonStore.attestSnapshot`), not by the pure compiler.
- `maxPromptBytes` is the only hard budget. Mandatory sections are measured
  first; over-budget mandatory content throws `COMPILE_BUDGET_EXCEEDED` and
  never truncates user input.
- Selected rows use a prefix policy; the exact assembled prompt (including the
  `SELECTED CANON ROWS (N, ...)` header and separators) is measured for each
  candidate. Every selected row is rendered or omitted with a reason.
- Every task-scoped unresolved outcome in the snapshot must be supplied with
  matching evidence; missing or inconsistent entries throw
  `COMPILE_UNRESOLVED_MISSING` / `COMPILE_UNRESOLVED_INVALID`.
- `maxEstimatedTokens` and `estimatedTokens` are advisory provenance and never
  reject.
- Assembly normalizes CRLF/CR to LF. `resultHash = SHA-256(prompt UTF-8)`.

## Composition

`CanonStore.attestSnapshot()` produces the immutable snapshot that this
compiler consumes. Runtime preparation (active-run check, `compileId`
generation, Canon read) belongs to the runtime layer, not this package.
