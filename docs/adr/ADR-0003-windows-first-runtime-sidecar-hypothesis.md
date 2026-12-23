# ADR-0003: Windows First; Out-of-Process Node Sidecar Is the Initial Runtime Hypothesis

- **Status:** Accepted (provisional hypothesis to be validated)
- **Date:** 2026-12-11
- **Supersedes:** none
- **Related:** [ADR-0001](ADR-0001-polycode-pivot.md),
  [ADR-0002](ADR-0002-theia-conditional-shell.md),
  [ERRATA](../decisions/ERRATA.md), [FEASIBILITY_REVIEW](../decisions/FEASIBILITY_REVIEW.md)

## Context

The runtime pivot in [ADR-0001](ADR-0001-polycode-pivot.md) leaves the process model
open. The shell decision in [ADR-0002](ADR-0002-theia-conditional-shell.md) keeps Theia
as the leading candidate but has not yet integrated a real runtime. The feasibility
review explicitly identifies the process model as an undecided cross-spike question.

The evidence environment is Windows (`Windows 10.0.26300 x64`), and the desktop gate in
ADR-0002 is Windows-specific. The first product target is therefore Windows.

The approved initial hypothesis is an **out-of-process Node sidecar supervised by the
Theia backend, using typed JSON-RPC over stdio**. This is a starting point for the
walking skeleton, not a frozen architecture.

## Decision

1. **Windows is the first target.** The first walking skeleton and the first desktop gate
   are Windows-first. Cross-platform support is a later decision.

2. **Initial runtime integration hypothesis:** an out-of-process Node sidecar supervised
   by the Theia backend, communicating over typed JSON-RPC on stdio.

   The intended shape is:

   - Theia frontend ↔ Theia backend: Theia’s existing RPC boundary.
   - Theia backend ↔ runtime sidecar: typed JSON-RPC over the sidecar’s stdio.
   - The sidecar owns the Violette ADE runtime; the Theia backend supervises its lifecycle.

3. **The hypothesis must be tested in the later walking skeleton.** It is not a permanent
   architectural commitment. If the skeleton shows unacceptable lifecycle, framing,
   cancellation, backpressure, or Windows process-management costs, another process model
   may replace it — including in-process or a local service — with a new ADR.

4. **The first mutation tools are `read`, `write`, and `edit` only.** General `bash` is
   excluded from the initial walking skeleton. Shell execution requires a later,
   explicit sandbox/approval decision and is not implied by this ADR.

## What the walking skeleton must test

At minimum:

- Sidecar spawn, supervision, clean shutdown, and restart.
- Typed JSON-RPC request/response and event delivery over stdio, including framing and
  backpressure.
- Cancellation of an in-flight request and termination of the sidecar without orphan
  processes.
- Sidecar crash and unknown-outcome handling; no blind retry of a non-idempotent
  mutation.
- Sequence numbering, event ordering, and reconnect/replay at the sidecar boundary.
- `read`, `write`, and `edit` behavior with Windows path handling and realpath-based
  confinement.
- Failure propagation from sidecar to Theia backend and then to the UI.
- No general `bash` path is exposed.

These are test requirements for the hypothesis, not a production contract freeze.

## Consequences

### Positive

- Crash isolation between the shell and the runtime.
- Cancellation and forced termination can use process lifecycle rather than patching a
  vendor loop.
- The runtime remains independently testable without Theia.
- No in-process loader patches are needed for the runtime boundary.
- Windows-first evidence matches the first desktop gate.

### Negative and costs

- Adds IPC, serialization, supervision, and lifecycle complexity.
- Cancellation, backpressure, and error propagation cross a process boundary.
- Windows process and path behavior must be tested explicitly.
- Two hops (frontend ↔ backend ↔ sidecar) increase observability requirements.
- Excluding general `bash` limits early automation and must not be silently relaxed.

### Risks to manage

- Orphaned sidecar processes.
- Unclear ownership of cancellation and restart.
- Event duplication or gaps at the sidecar boundary.
- Silent reintroduction of shell execution.
- Treating the hypothesis as a permanent commitment before the skeleton evidence.

## Compliance and enforcement

- The later walking skeleton owns the evidence for this hypothesis.
- The first tool surface must be exactly `read`, `write`, and `edit`; any `bash` or shell
  path is out of scope and must fail review.
- If the process model changes, a superseding ADR is required. Chat decisions do not
  change it.
- No production implementation is authorized by this ADR.

## Evidence

- [Independent feasibility review](../decisions/FEASIBILITY_REVIEW.md) — process model
  listed as undecided.
- [ADR-0001](ADR-0001-polycode-pivot.md) — runtime boundaries and durability
  requirements.
- [ADR-0002](ADR-0002-theia-conditional-shell.md) — Windows desktop gate.
- [ERRATA](../decisions/ERRATA.md) — limits of the spike evidence.
- [Verified spike commits](../decisions/SPIKE_BASELINE.md).

## Out of scope

This ADR does not authorize implementation, freeze the runtime contracts, select the
final IPC schema, approve general shell execution, or decide cross-platform support. It
does not replace the Windows Electron desktop gate in ADR-0002.
