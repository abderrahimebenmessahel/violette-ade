# ADR-0001: Polycode Pivot — Violette ADE-Owned Runtime Boundaries

- **Status:** Accepted
- **Date:** 2026-12-11
- **Supersedes:** none
- **Related:** [ADR-0002](ADR-0002-theia-conditional-shell.md),
  [ADR-0003](ADR-0003-windows-first-runtime-sidecar-hypothesis.md),
  [ERRATA](../decisions/ERRATA.md), [FEASIBILITY_REVIEW](../decisions/FEASIBILITY_REVIEW.md)

## Context

The Polycode feasibility spike evaluated the published
`@polylogicai/polycode@2.0.0-rc.0` npm tarball (MIT, gitHead
`1c62e5d61ee970ba5197693a4dba1497fd4d6d20`). The canonical Git repository was not
publicly accessible, and the tarball omits the upstream test suite.

The spike demonstrated a reusable core:

- `AgenticLoop` and `createCanon` can be imported directly without the CLI.
- Canon persists across real process boundaries and detects payload, hash-chain,
  deletion, and reorder corruption.
- Final packet assembly is deterministic for fixed inputs and fixed selector output.
- The fallback Compile path is small and flat for the tested synthetic histories.

It also demonstrated disqualifying gaps for the intended desktop ADE:

- There is no cancellation API; `AbortSignal` is ignored and process termination is the
  only stop mechanism.
- There is no host-controlled ToolGateway; `runTool` is private and hard-coded, and the
  spike’s gateway required an in-memory source patch.
- Crash consistency is absent: no pre-image, durable `tool.started`, `fsync`,
  `tool.outcome_unknown`, reconciliation, or persisted retry guard.
- Compile has no budget enforcement, and its determinism is not end-to-end.
- The published loop has default network-egress paths (hosted inference proxy,
  Wikipedia witness calls, optional Supabase/OpenAI synchronization).
- There is no upstream regression suite or public maintenance history for the pinned
  release.

The independent review concluded **PIVOT**: keep the proven ideas, reject the published
integration boundary, and build a Violette ADE-owned runtime. The approved engineering
decision is recorded here.

## Decision

1. **Reject the published integration boundary for production.** The published
   `AgenticLoop`, the CLI (`bin/polycode.mjs`), the MCP entrypoint
   (`bin/polycode-mcp.mjs`), loader patches, and the hard-coded tool execution switch are
   not production integration boundaries.

2. **Retain the pinned npm tarball only as an MIT-licensed reference implementation.**
   The source is imported read-only under `vendor/polycode-reference/` with `LICENSE` and
   `SOURCE.json`. It must not be wired into any application build, package dependency,
   bundler entry, or runtime path.

3. **Violette ADE owns and maintains a new runtime with explicit boundaries.** The runtime must
   expose, at minimum:

   - `ProviderPort`
   - `ToolGateway`
   - cancellation
   - filesystem/process boundaries
   - event boundaries
   - persistence
   - durability

   These are first-class contracts, not patches over vendor internals.

4. **Reuse of Canon/Compile/replay/witness is conditional.** Those components may be
   copied, adapted, or reimplemented only after:
   - module-level characterization tests exist for the behavior being reused; and
   - license and provenance are recorded.

   The characterization tests must cover the module’s actual contract, including error
   paths and the preconditions under which determinism or verification is claimed.

5. **No hidden network egress by default.** The product must not enable any Polycode
   hosted proxy, Wikipedia witness egress, Supabase/OpenAI synchronization, or other
   ancillary network egress by default. Explicit model-provider calls selected and
   configured by the host/user are the intended exception; they must not fall back
   silently to a vendor-hosted proxy.

## What this means in practice

- The reference source is evidence and a reading aid, not a dependency. Production code
  must not import it. If a module is reused, it is copied or reimplemented into the
  Violette ADE runtime with its own tests and provenance record.
- Cancellation, crash consistency, approvals, and tool execution are runtime
  requirements from the start. They cannot be deferred behind a vendor patch.
- The MIT copyright notice and permission notice must remain with any copied or
  substantially adapted code. The Polycode name and visual identity are not licensed for
  product use.
- The absence of an upstream test suite means Violette ADE’s characterization tests are the
  regression net for any reused module.

## Consequences

### Positive

- The runtime boundary is owned, testable, and replaceable.
- Cancellation and durability can be designed correctly instead of threaded through a
  CLI-shaped loop.
- Hidden egress and vendor-hosted inference fallbacks are excluded by design.
- The reference source remains available for study without creating an unowned production
  dependency.

### Negative and costs

- Violette ADE must implement and test more runtime code than a vendor adoption would require.
- There is no upstream regression suite to lean on; characterization tests are mandatory.
- Reused algorithms still require license/provenance records and maintenance ownership.
- The pinned release is a release candidate with no public history; it cannot be treated
  as a stable upstream.

### Risks to manage

- Accidental import of `vendor/polycode-reference` into a build.
- Copying code without a provenance record or characterization tests.
- Reintroducing hidden egress while implementing providers or witnesses.
- Treating the reference tarball as a supported dependency.

## Compliance and enforcement

- `vendor/polycode-reference/` is reference-only and excluded from every build graph.
  It has no workspace entry and no package dependency edge.
- The `task/contracts-conformance` work must add a check that fails if production code
  imports the reference tree or introduces default egress paths.
- Any reused module must carry a provenance record and characterization tests before it
  is merged into a production package.
- `LICENSE` and `SOURCE.json` must remain in `vendor/polycode-reference/`.

## Evidence

- [Archived Polycode decision memo](../decisions/spikes/polycode/DECISION_MEMO.md)
- [Archived dependency map](../decisions/spikes/polycode/DEPENDENCY_MAP.md)
- [Archived SOURCE.json](../decisions/spikes/polycode/SOURCE.json)
- [Independent feasibility review](../decisions/FEASIBILITY_REVIEW.md)
- [ERRATA — evidence interpretation corrections](../decisions/ERRATA.md)
- [Verified spike commits](../decisions/SPIKE_BASELINE.md)
- [Reference source provenance](../../vendor/polycode-reference/SOURCE.json)

## Out of scope

This ADR does not select the shell, the process model, or the first mutation tools. Those
are covered by [ADR-0002](ADR-0002-theia-conditional-shell.md) and
[ADR-0003](ADR-0003-windows-first-runtime-sidecar-hypothesis.md). It does not authorize
production implementation.
