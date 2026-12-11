# ADR-0002: Theia Is a Conditional Shell Candidate — One Windows Electron Desktop Gate

- **Status:** Accepted (conditional candidate; not a production commitment)
- **Date:** 2026-12-11
- **Supersedes:** none
- **Related:** [ADR-0001](ADR-0001-polycode-pivot.md),
  [ADR-0003](ADR-0003-windows-first-runtime-sidecar-hypothesis.md),
  [ERRATA](../decisions/ERRATA.md), [FEASIBILITY_REVIEW](../decisions/FEASIBILITY_REVIEW.md)

## Context

The Theia spike produced real browser-target evidence at Theia 1.77.1:

- A custom React task console registered through Theia DI.
- Frontend/backend RPC with `RpcConnectionHandler` and a client proxy.
- `afterSeq` gap replay, duplicate suppression, and out-of-order buffering at the
  application level.
- Monaco opening an existing file and rendering a real side-by-side diff through
  `DiffUris`.
- Cancellation and task switching in the spike UI.
- 7/7 protocol tests, 8/8 UI smoke checks, and a clean production browser build.

The spike did **not** prove desktop production readiness:

- No Electron target, installer, packaged launch, signing, notarization, or auto-update.
- No real websocket drop or backend restart; reconnect evidence is application-level.
- No terminal (`@theia/terminal` + `node-pty`) evidence.
- No multi-window/multi-client routing evidence; the FakeRuntime server stores a single
  client proxy.
- No real-runtime integration.
- The extension uses deep `@theia/core/lib/...` imports and one deprecated symbol,
  `WebSocketConnectionProvider`; this is not a semver-stable public façade.
- The spike’s `drivelist` workaround uses a fake native binary and a global
  `Module._load` patch. It is documented as non-production and must not ship.

The independent review recommended **conditional GO for a packaging/integration gate
only**, not a production commitment.

## Decision

1. **Theia remains the leading shell candidate.** No alternative shell is started
   pre-emptively.

2. **Browser-shell evidence is not desktop-production evidence.** The browser spike
   justifies the next gate; it does not justify a production commitment or packaging
   claims.

3. **Authorize one Windows Electron desktop gate.** The gate must produce and launch an
   unsigned packaged Windows desktop build of the Theia application and repeat the
   demonstrated shell behaviors against that packaged build.

4. **Unsigned packaged execution is sufficient for this gate.** Signing, notarization,
   auto-update, and installer branding are later release gates, not prerequisites for
   this desktop gate.

5. **Prohibit production reliance on environment patches.** Any shipped global
   `Module._load` patch, fake native binary, or `drivelist` shim is prohibited. The
   packaged build must use real native modules for the target runtime, or the gate must
   fail/inconclusive rather than fake them.

## Gate definition

The gate is evidence-gathering, not production approval. At minimum it must:

1. Create or switch to an Electron target using `@theia/electron` on Windows.
2. Produce an unsigned packaged Windows build and launch it as a desktop application.
   An installer is not required for this gate; installer branding is later.
3. Against the packaged app, repeat the demonstrated shell behaviors:
   - launch the workbench;
   - open the custom task console;
   - stream events from the fake/backend service;
   - approve and deny a request;
   - open a file in Monaco and render a diff;
   - cancel a run;
   - switch between two tasks without transcript mixing.
4. Use real native modules for the packaged runtime. Do not ship or rely on a global
   `Module._load` patch, a fake native binary, or a `drivelist` shim.
5. Record reproducible build/package commands, logs, screenshots, and native-module
   verification.

Known limitations that remain outside this gate and must not be claimed as proven:

- real transport drop and backend restart;
- terminal and `node-pty`;
- multi-window/multi-client routing;
- real-runtime integration;
- signing, notarization, auto-update, installer branding;
- production UI scope.

## Consequences

### Positive

- The expensive and uncertain desktop-packaging question is tested before a production
  shell commitment.
- The gate reuses the demonstrated browser shell and focuses on the actual missing
  evidence: Electron packaging and native modules on Windows.
- Prohibiting the shim prevents a test-only environment patch from becoming a shipped
  dependency.

### Negative and costs

- The gate may fail on native-module or Theia packaging limits; that outcome is useful
  and must be reported, not worked around with fakes.
- Deep imports and the deprecated symbol create upgrade/migration work.
- A passing gate still does not prove transport resilience, terminal, multi-window
  routing, or real-runtime integration.

### If the gate fails

Revisit the shell choice with the failure evidence. Do not start an alternative shell
before the gate result exists. A failure caused by native-module or packaging limits is
evidence about the shell candidate, not a reason to hide the limitation.

## Compliance and enforcement

- The `task/theia-windows-desktop-gate` work owns the gate artifacts and report.
- The packaged build must contain no global `Module._load` patch, fake native binary, or
  `drivelist` shim. A build/log check must fail if one is present.
- No production dependency on `vendor/polycode-reference` may be introduced by this gate.
- The gate report must link every claim to a command, log, screenshot, or source file,
  and must mark incomplete evidence INCONCLUSIVE.

## Evidence

- [Archived Theia decision memo](../decisions/spikes/theia/DECISION_MEMO.md)
- [Archived Theia integration map](../decisions/spikes/theia/INTEGRATION_MAP.md)
- [Independent feasibility review](../decisions/FEASIBILITY_REVIEW.md)
- [ERRATA — evidence interpretation corrections](../decisions/ERRATA.md)
- [Verified spike commits](../decisions/SPIKE_BASELINE.md)
- Re-run evidence: [protocol tests](../decisions/evidence/theia-rerun/protocol-tests.log),
  [build](../decisions/evidence/theia-rerun/build.log),
  [UI smoke](../decisions/evidence/theia-rerun/ui-smoke.json)

## Out of scope

This ADR does not approve production implementation, signing/notarization, auto-update,
installer branding, the runtime process model, or the first mutation tools. Those are
covered by [ADR-0003](ADR-0003-windows-first-runtime-sidecar-hypothesis.md) or later
release gates.
