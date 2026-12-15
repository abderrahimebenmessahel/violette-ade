# Verification run summary

- Run: cbae4b9a-d7e8-46a3-9d31-fcfc59560a6d (mode auto; layers conformance,e2e,integration,performance,security; git 72592fbcc0dc56b1134a7e4ad6385e5b59edb897)
- Generated: 2026-12-15T14:55:11.191Z
- Node/npm: 22.24.0 / 10.9.9
- Composition: novaade-skeleton-composition (real; target novaade-real-composition; reference fakes: false)
- Result: 139 PASS, 0 FAIL, 12 NOT_RUN (0 blocking), 1 NOT_APPLICABLE

| Status | Mode | ID | Owners | Detail |
|---|---|---|---|---|
| PASS | static | TOOLCHAIN | A6 | node 22.24.0, npm 10.9.9 |
| PASS | static | SEC-TOOLCHAIN | A6 | node 22.24.0, npm 10.9.9 |
| PASS | static | SEC-PROFILE:runtime-production | A6 | scanned 95 file(s) in 9 production package(s) [runtime-core, canon, compile, blob-store, runtime-host, client-sdk, execution, review, skeleton-composition]; 31 documented exclusion(s); 0 findings |
| PASS | static | SEC-PROFILE:shell-production | A5, A6 | scanned 31 file(s) under apps/ade; 102 classified allowance(s) by explicit rule; 3 documented exclusion(s); 0 findings |
| NOT_RUN | static | SEC-PROFILE:artifact | A5, A6 | no packaged Windows artifact found; a source-only scan does not prove the packaged artifact clean |
| PASS | static | SEC-SECRET-HYGIENE | A6 | scanned 31 file(s) |
| NOT_RUN | real | SEC-REAL-PROVIDER-SMOKE | A4, A6 | no externally supplied real-provider credentials/adapter; deterministic local mock only |
| PASS | baseline | FROZEN-SUITE-MAIN | A6 | 71/71 tests passed (0 fail, 0 skipped) |
| PASS | baseline | FROZEN-SUITE-ADVERSARIAL | A6 | 30/30 tests passed (0 fail, 0 skipped) |
| PASS | baseline | CONF-BASE:duplicate-command-delivery | A4, A1, A3 | docs/contracts/TRACEABILITY.md — scenario duplicate-command-delivery (TEX-2, TEX-3, TOOL-1, TOOL-7, RUN-3, TRANS-9, TOOL-5) |
| PASS | baseline | CONF-BASE:cancel-before-tool-side-effect | A1, A4 | docs/contracts/TRACEABILITY.md — scenario cancel-before-tool-side-effect (CAN-2, CAN-4, TOOL-7) |
| PASS | baseline | CONF-BASE:external-modification-while-awaiting-approval | A4 | docs/contracts/TRACEABILITY.md — scenario external-modification-while-awaiting-approval (TEX-6, TEX-8, FS-5) |
| PASS | baseline | CONF-BASE:crash-before-tool-started | A4 | docs/contracts/TRACEABILITY.md — scenario crash-before-tool-started (REC-7, TEX-5, FS-3, FS-4) |
| PASS | baseline | CONF-BASE:crash-after-started-before-mutation | A4, A1 | docs/contracts/TRACEABILITY.md — scenario crash-after-started-before-mutation (REC-1, REC-2, REC-5, REC-8, RUN-7) |
| PASS | baseline | CONF-BASE:crash-after-rename-before-finished | A4 | docs/contracts/TRACEABILITY.md — scenario crash-after-rename-before-finished (REC-1, REC-2, REC-9, FS-5, FS-7) |
| PASS | baseline | CONF-BASE:unknown-outcome-blocks-mutations | A1, A4 | docs/contracts/TRACEABILITY.md — scenario unknown-outcome-blocks-mutations (RUN-7, RUN-8, TEX-5, REC-3, REC-4, REC-6, REC-11) |
| PASS | baseline | CONF-BASE:ambiguous-outcome-requires-user-decision | A4, A1 | docs/contracts/TRACEABILITY.md — scenario ambiguous-outcome-requires-user-decision (REC-3, REC-4, REC-6) |
| PASS | baseline | CONF-BASE:reconnect-with-gap-and-out-of-order | A3 | docs/contracts/TRACEABILITY.md — scenario reconnect-with-gap-and-out-of-order (TRANS-2, TRANS-3, TRANS-4, TRANS-5, TRANS-7) |
| PASS | baseline | CONF-BASE:restart-seq-continuity-and-replay | A3 | docs/contracts/TRACEABILITY.md — scenario restart-seq-continuity-and-replay (TRANS-3, TRANS-6, TRANS-8, TRANS-9) |
| PASS | baseline | CONF-BASE:cancel-during-provider-streaming | A1, A4, A3 | docs/contracts/TRACEABILITY.md — scenario cancel-during-provider-streaming (CAN-1, CAN-5, PROV-2, PROV-5, TRANS-8) |
| PASS | baseline | CONF-BASE:provider-explicit-config-and-independence | A4, A6 | docs/contracts/TRACEABILITY.md — scenario provider-explicit-config-and-independence (PROV-1, PROV-3, PROV-4, SEC-1) |
| PASS | baseline | CONF-BASE:oversized-user-input | A2 | docs/contracts/TRACEABILITY.md — scenario oversized-user-input (CMP-2, CMP-3) |
| PASS | baseline | CONF-BASE:selected-non-renderable-rows | A2 | docs/contracts/TRACEABILITY.md — scenario selected-non-renderable-rows (CMP-4, CMP-5, CMP-11) |
| PASS | baseline | CONF-BASE:compile-read-only-and-deterministic | A2 | docs/contracts/TRACEABILITY.md — scenario compile-read-only-and-deterministic (CMP-1, CMP-2, CMP-3, CMP-6, CMP-9, CANON-7) |
| PASS | baseline | CONF-BASE:malformed-and-truncated-canon-tail | A2, A1, A4 | docs/contracts/TRACEABILITY.md — scenario malformed-and-truncated-canon-tail (CANON-2, CANON-3, CANON-10, CMP-7, REC-10) |
| PASS | baseline | CONF-BASE:tampered-canon-row-hash | A2 | docs/contracts/TRACEABILITY.md — scenario tampered-canon-row-hash (CANON-2, CANON-10) |
| PASS | baseline | CONF-BASE:symlink-escape-and-stale-base-rejection | A4 | docs/contracts/TRACEABILITY.md — scenario symlink-escape-and-stale-base-rejection (SEC-5, TEX-6, TEX-7, TEX-8) |
| PASS | baseline | CONF-BASE:file-mutation-durability-order | A4 | docs/contracts/TRACEABILITY.md — scenario file-mutation-durability-order (FS-1, FS-2, FS-3, FS-4, FS-5, FS-6, FS-7, TEX-9, TEX-10, SEC-7) |
| PASS | baseline | CONF-BASE:write-new-file-with-empty-base | A4 | docs/contracts/TRACEABILITY.md — scenario write-new-file-with-empty-base (FS-7, TEX-11) |
| PASS | baseline | CONF-BASE:approval-bound-to-exact-proposal | A4 | docs/contracts/TRACEABILITY.md — scenario approval-bound-to-exact-proposal (TOOL-2, TOOL-3, TOOL-4, TOOL-5, TOOL-6, TOOL-7, TEX-1) |
| PASS | baseline | CONF-BASE:cancel-during-tool-execution | A1, A4 | docs/contracts/TRACEABILITY.md — scenario cancel-during-tool-execution (CAN-3, CAN-6, TEX-9) |
| PASS | baseline | CONF-BASE:one-writer-canon-lease | A2 | docs/contracts/TRACEABILITY.md — scenario one-writer-canon-lease (CANON-1) |
| PASS | baseline | CONF-BASE:durable-persist-before-publication | A3 | docs/contracts/TRACEABILITY.md — scenario durable-persist-before-publication (TRANS-1) |
| PASS | baseline | CONF-BASE:sequential-runs-per-task | A1, A3 | docs/contracts/TRACEABILITY.md — scenario sequential-runs-per-task (RUN-3, RUN-3a, RUN-5, RUN-9, CAN-7, TRANS-6) |
| PASS | baseline | CONF-BASE:cancel-races-provider-completion | A1 | docs/contracts/TRACEABILITY.md — scenario cancel-races-provider-completion (CAN-1, CAN-7, CAN-8, RUN-5) |
| PASS | baseline | CONF-BASE:one-provider-turn-and-one-outstanding-tool | A1, COORDINATOR | docs/contracts/TRACEABILITY.md — scenario one-provider-turn-and-one-outstanding-tool (RUN-10, F10, TURN_IN_PROGRESS) |
| PASS | baseline | CONF-BASE:unresolved-survives-cancel | A1, A4 | docs/contracts/TRACEABILITY.md — scenario unresolved-survives-cancel (RUN-14, F14, REC-11, RUN-7, REC-6) |
| PASS | baseline | CONF-BASE:reconcile-window-is-reentrant | A1, A4 | docs/contracts/TRACEABILITY.md — scenario reconcile-window-is-reentrant (REC-6, REC-10, REC-12, REC-13) |
| PASS | baseline | CONF-BASE:crashed-read-aborts-and-does-not-block | A4, A1 | docs/contracts/TRACEABILITY.md — scenario crashed-read-aborts-and-does-not-block (REC-1, F9, RUN-7) |
| PASS | baseline | CONF-BASE:canon-repair-incomplete-final-frame | A2 | docs/contracts/TRACEABILITY.md — scenario canon-repair-incomplete-final-frame (CANON-3, CANON-9, CANON-10, F5) |
| PASS | baseline | CONF-BASE:canon-repair-refuses-non-tail-corruption | A2 | docs/contracts/TRACEABILITY.md — scenario canon-repair-refuses-non-tail-corruption (CANON-3, CANON-9, F5) |
| PASS | baseline | CONF-BASE:torn-tool-started-and-finished-appends | A2, A4 | docs/contracts/TRACEABILITY.md — scenario torn-tool-started-and-finished-appends (CANON-9, CANON-10, F5, REC-1, REC-7, REC-9) |
| PASS | baseline | CONF-BASE:lease-requires-human-override | A2 | docs/contracts/TRACEABILITY.md — scenario lease-requires-human-override (CANON-1, CANON-1a, CANON-1b, F13) |
| PASS | baseline | CONF-BASE:transport-backpressure-bounds-subscriber-queues | A3 | docs/contracts/TRACEABILITY.md — scenario transport-backpressure-bounds-subscriber-queues (TRANS-10, F15) |
| PASS | baseline | CONF-BASE:canon-size-metric-is-not-an-event | A2 | docs/contracts/TRACEABILITY.md — scenario canon-size-metric-is-not-an-event (CANON-11, F20) |
| PASS | baseline | CONF-BASE:read-byte-ranges | A4 | docs/contracts/TRACEABILITY.md — scenario read-byte-ranges (TOOL-9, READ-1, READ-2, READ-3, F9) |
| PASS | baseline | CONF-BASE:links-resolving-inside-allowed-and-hardlinks-rejected | A4, A6 | docs/contracts/TRACEABILITY.md — scenario links-resolving-inside-allowed-and-hardlinks-rejected (TEX-7, SEC-5, SEC-9, F11, F16) |
| PASS | baseline | CONF-BASE:agent-loop-read-write-and-limit | A4, A1 | docs/contracts/TRACEABILITY.md — scenario agent-loop-read-write-and-limit (PROV-6, PROV-7, CAN-5, TOOL-9, AGENT-1, AGENT-2, AGENT-3, AGENT-4, F7, F10) |
| PASS | baseline | CONF-BASE:agent-loop-projection-is-bounded-and-redacted | A4 | docs/contracts/TRACEABILITY.md — scenario agent-loop-projection-is-bounded-and-redacted (AGENT-5, SEC-8, PROV-7) |
| PASS | baseline | CONF-BASE:agent-loop-write-requires-user-approval | A4 | docs/contracts/TRACEABILITY.md — scenario agent-loop-write-requires-user-approval (TOOL-9, AGENT-2, AGENT-3, F6) |
| PASS | baseline | CONF-BASE:agent-loop-iteration-limit | A4, A1 | docs/contracts/TRACEABILITY.md — scenario agent-loop-iteration-limit (AGENT-4, RUN-10) |
| PASS | baseline | CONF-BASE:aborted-turn-never-executes-a-tool-call | A1, A4 | docs/contracts/TRACEABILITY.md — scenario aborted-turn-never-executes-a-tool-call (CAN-5, AGENT-5) |
| PASS | baseline | CONF-BASE:compile-attestation-budget-and-purity | A2 | docs/contracts/TRACEABILITY.md — scenario compile-attestation-budget-and-purity (CMP-1, CMP-2, CMP-3, CMP-7a, CMP-12, CMP-13, F6, F8, F19) |
| PASS | baseline | CONF-BASE:jsonrpc-stdio-process-boundary | A3 | docs/contracts/TRACEABILITY.md — scenario jsonrpc-stdio-process-boundary (RPC-1, RPC-3, RPC-4, RPC-5, RPC-6, TRANS-2, TRANS-6, F7) |
| PASS | baseline | CONF-BASE:one-outstanding-tool-per-run | A1 | docs/contracts/TRACEABILITY.md — scenario one-outstanding-tool-per-run (RUN-10, F10) |
| PASS | real | CONF-REAL:duplicate-command-delivery | A4, A1, A3 | docs/contracts/TRACEABILITY.md — scenario duplicate-command-delivery (TEX-2, TEX-3, TOOL-1, TOOL-7, RUN-3, TRANS-9, TOOL-5) |
| PASS | real | CONF-REAL:cancel-before-tool-side-effect | A1, A4 | docs/contracts/TRACEABILITY.md — scenario cancel-before-tool-side-effect (CAN-2, CAN-4, TOOL-7) |
| PASS | real | CONF-REAL:external-modification-while-awaiting-approval | A4 | docs/contracts/TRACEABILITY.md — scenario external-modification-while-awaiting-approval (TEX-6, TEX-8, FS-5) |
| PASS | real | CONF-REAL:crash-before-tool-started | A4 | docs/contracts/TRACEABILITY.md — scenario crash-before-tool-started (REC-7, TEX-5, FS-3, FS-4) |
| PASS | real | CONF-REAL:crash-after-started-before-mutation | A4, A1 | docs/contracts/TRACEABILITY.md — scenario crash-after-started-before-mutation (REC-1, REC-2, REC-5, REC-8, RUN-7) |
| PASS | real | CONF-REAL:crash-after-rename-before-finished | A4 | docs/contracts/TRACEABILITY.md — scenario crash-after-rename-before-finished (REC-1, REC-2, REC-9, FS-5, FS-7) |
| PASS | real | CONF-REAL:unknown-outcome-blocks-mutations | A1, A4 | docs/contracts/TRACEABILITY.md — scenario unknown-outcome-blocks-mutations (RUN-7, RUN-8, TEX-5, REC-3, REC-4, REC-6, REC-11) |
| PASS | real | CONF-REAL:ambiguous-outcome-requires-user-decision | A4, A1 | docs/contracts/TRACEABILITY.md — scenario ambiguous-outcome-requires-user-decision (REC-3, REC-4, REC-6) |
| PASS | real | CONF-REAL:reconnect-with-gap-and-out-of-order | A3 | docs/contracts/TRACEABILITY.md — scenario reconnect-with-gap-and-out-of-order (TRANS-2, TRANS-3, TRANS-4, TRANS-5, TRANS-7) |
| PASS | real | CONF-REAL:restart-seq-continuity-and-replay | A3 | docs/contracts/TRACEABILITY.md — scenario restart-seq-continuity-and-replay (TRANS-3, TRANS-6, TRANS-8, TRANS-9) |
| PASS | real | CONF-REAL:cancel-during-provider-streaming | A1, A4, A3 | docs/contracts/TRACEABILITY.md — scenario cancel-during-provider-streaming (CAN-1, CAN-5, PROV-2, PROV-5, TRANS-8) |
| PASS | real | CONF-REAL:provider-explicit-config-and-independence | A4, A6 | docs/contracts/TRACEABILITY.md — scenario provider-explicit-config-and-independence (PROV-1, PROV-3, PROV-4, SEC-1) |
| PASS | real | CONF-REAL:oversized-user-input | A2 | docs/contracts/TRACEABILITY.md — scenario oversized-user-input (CMP-2, CMP-3) |
| PASS | real | CONF-REAL:selected-non-renderable-rows | A2 | docs/contracts/TRACEABILITY.md — scenario selected-non-renderable-rows (CMP-4, CMP-5, CMP-11) |
| PASS | real | CONF-REAL:compile-read-only-and-deterministic | A2 | docs/contracts/TRACEABILITY.md — scenario compile-read-only-and-deterministic (CMP-1, CMP-2, CMP-3, CMP-6, CMP-9, CANON-7) |
| PASS | real | CONF-REAL:malformed-and-truncated-canon-tail | A2, A1, A4 | docs/contracts/TRACEABILITY.md — scenario malformed-and-truncated-canon-tail (CANON-2, CANON-3, CANON-10, CMP-7, REC-10) |
| PASS | real | CONF-REAL:tampered-canon-row-hash | A2 | docs/contracts/TRACEABILITY.md — scenario tampered-canon-row-hash (CANON-2, CANON-10) |
| PASS | real | CONF-REAL:symlink-escape-and-stale-base-rejection | A4 | docs/contracts/TRACEABILITY.md — scenario symlink-escape-and-stale-base-rejection (SEC-5, TEX-6, TEX-7, TEX-8) |
| PASS | real | CONF-REAL:file-mutation-durability-order | A4 | docs/contracts/TRACEABILITY.md — scenario file-mutation-durability-order (FS-1, FS-2, FS-3, FS-4, FS-5, FS-6, FS-7, TEX-9, TEX-10, SEC-7) |
| PASS | real | CONF-REAL:write-new-file-with-empty-base | A4 | docs/contracts/TRACEABILITY.md — scenario write-new-file-with-empty-base (FS-7, TEX-11) |
| PASS | real | CONF-REAL:approval-bound-to-exact-proposal | A4 | docs/contracts/TRACEABILITY.md — scenario approval-bound-to-exact-proposal (TOOL-2, TOOL-3, TOOL-4, TOOL-5, TOOL-6, TOOL-7, TEX-1) |
| PASS | real | CONF-REAL:cancel-during-tool-execution | A1, A4 | docs/contracts/TRACEABILITY.md — scenario cancel-during-tool-execution (CAN-3, CAN-6, TEX-9) |
| PASS | real | CONF-REAL:one-writer-canon-lease | A2 | docs/contracts/TRACEABILITY.md — scenario one-writer-canon-lease (CANON-1) |
| PASS | real | CONF-REAL:durable-persist-before-publication | A3 | docs/contracts/TRACEABILITY.md — scenario durable-persist-before-publication (TRANS-1) |
| PASS | real | CONF-REAL:sequential-runs-per-task | A1, A3 | docs/contracts/TRACEABILITY.md — scenario sequential-runs-per-task (RUN-3, RUN-3a, RUN-5, RUN-9, CAN-7, TRANS-6) |
| PASS | real | CONF-REAL:cancel-races-provider-completion | A1 | docs/contracts/TRACEABILITY.md — scenario cancel-races-provider-completion (CAN-1, CAN-7, CAN-8, RUN-5) |
| PASS | real | CONF-REAL:one-provider-turn-and-one-outstanding-tool | A1, COORDINATOR | docs/contracts/TRACEABILITY.md — scenario one-provider-turn-and-one-outstanding-tool (RUN-10, F10, TURN_IN_PROGRESS) |
| PASS | real | CONF-REAL:unresolved-survives-cancel | A1, A4 | docs/contracts/TRACEABILITY.md — scenario unresolved-survives-cancel (RUN-14, F14, REC-11, RUN-7, REC-6) |
| PASS | real | CONF-REAL:reconcile-window-is-reentrant | A1, A4 | docs/contracts/TRACEABILITY.md — scenario reconcile-window-is-reentrant (REC-6, REC-10, REC-12, REC-13) |
| PASS | real | CONF-REAL:crashed-read-aborts-and-does-not-block | A4, A1 | docs/contracts/TRACEABILITY.md — scenario crashed-read-aborts-and-does-not-block (REC-1, F9, RUN-7) |
| PASS | real | CONF-REAL:canon-repair-incomplete-final-frame | A2 | docs/contracts/TRACEABILITY.md — scenario canon-repair-incomplete-final-frame (CANON-3, CANON-9, CANON-10, F5) |
| PASS | real | CONF-REAL:canon-repair-refuses-non-tail-corruption | A2 | docs/contracts/TRACEABILITY.md — scenario canon-repair-refuses-non-tail-corruption (CANON-3, CANON-9, F5) |
| PASS | real | CONF-REAL:torn-tool-started-and-finished-appends | A2, A4 | docs/contracts/TRACEABILITY.md — scenario torn-tool-started-and-finished-appends (CANON-9, CANON-10, F5, REC-1, REC-7, REC-9) |
| PASS | real | CONF-REAL:lease-requires-human-override | A2 | docs/contracts/TRACEABILITY.md — scenario lease-requires-human-override (CANON-1, CANON-1a, CANON-1b, F13) |
| PASS | real | CONF-REAL:transport-backpressure-bounds-subscriber-queues | A3 | docs/contracts/TRACEABILITY.md — scenario transport-backpressure-bounds-subscriber-queues (TRANS-10, F15) |
| PASS | real | CONF-REAL:canon-size-metric-is-not-an-event | A2 | docs/contracts/TRACEABILITY.md — scenario canon-size-metric-is-not-an-event (CANON-11, F20) |
| PASS | real | CONF-REAL:read-byte-ranges | A4 | docs/contracts/TRACEABILITY.md — scenario read-byte-ranges (TOOL-9, READ-1, READ-2, READ-3, F9) |
| PASS | real | CONF-REAL:links-resolving-inside-allowed-and-hardlinks-rejected | A4, A6 | docs/contracts/TRACEABILITY.md — scenario links-resolving-inside-allowed-and-hardlinks-rejected (TEX-7, SEC-5, SEC-9, F11, F16) |
| PASS | real | CONF-REAL:agent-loop-read-write-and-limit | A4, A1 | docs/contracts/TRACEABILITY.md — scenario agent-loop-read-write-and-limit (PROV-6, PROV-7, CAN-5, TOOL-9, AGENT-1, AGENT-2, AGENT-3, AGENT-4, F7, F10) |
| PASS | real | CONF-REAL:agent-loop-projection-is-bounded-and-redacted | A4 | docs/contracts/TRACEABILITY.md — scenario agent-loop-projection-is-bounded-and-redacted (AGENT-5, SEC-8, PROV-7) |
| PASS | real | CONF-REAL:agent-loop-write-requires-user-approval | A4 | docs/contracts/TRACEABILITY.md — scenario agent-loop-write-requires-user-approval (TOOL-9, AGENT-2, AGENT-3, F6) |
| PASS | real | CONF-REAL:agent-loop-iteration-limit | A4, A1 | docs/contracts/TRACEABILITY.md — scenario agent-loop-iteration-limit (AGENT-4, RUN-10) |
| PASS | real | CONF-REAL:aborted-turn-never-executes-a-tool-call | A1, A4 | docs/contracts/TRACEABILITY.md — scenario aborted-turn-never-executes-a-tool-call (CAN-5, AGENT-5) |
| PASS | real | CONF-REAL:compile-attestation-budget-and-purity | A2 | docs/contracts/TRACEABILITY.md — scenario compile-attestation-budget-and-purity (CMP-1, CMP-2, CMP-3, CMP-7a, CMP-12, CMP-13, F6, F8, F19) |
| PASS | real | CONF-REAL:jsonrpc-stdio-process-boundary | A3 | docs/contracts/TRACEABILITY.md — scenario jsonrpc-stdio-process-boundary (RPC-1, RPC-3, RPC-4, RPC-5, RPC-6, TRANS-2, TRANS-6, F7) |
| PASS | real | CONF-REAL:one-outstanding-tool-per-run | A1 | docs/contracts/TRACEABILITY.md — scenario one-outstanding-tool-per-run (RUN-10, F10) |
| PASS | baseline | BASE:INT-01 | A4 | A6 objective 3 — model/tool/approval/diff/completion integration |
| PASS | baseline | BASE:INT-02 | A1, A3, A2 | A6 objective 3 — second sequential run (RUN-3a, TRANS-6) |
| PASS | baseline | BASE:INT-03 | A1, A4 | A6 objective 3 — concurrent approvals from two clients (CMD-1..3, TOOL-5) |
| PASS | baseline | BASE:INT-04 | A1, A4, A3 | A6 objective 3 — cancellation at provider completion (RUN-5, PROV-2) |
| PASS | baseline | BASE:INT-05 | A4 | A6 objective 3 — external modification while awaiting approval (TEX-6, TEX-8) |
| PASS | baseline | BASE:INT-06 | A4 | A6 objective 3 — crash matrix and reconciliation (REC-7, TOOL-8) |
| PASS | baseline | BASE:INT-07 | A4 | A6 objective 3 — crash matrix and reconciliation (REC-1, REC-2, REC-8) |
| PASS | baseline | BASE:INT-08 | A4 | A6 objective 3 — crash matrix and reconciliation (REC-2, REC-9, FS-7) |
| PASS | baseline | BASE:INT-09 | A2, A4 | A6 objective 3 — crash matrix and reconciliation (CANON-9, CANON-10) |
| PASS | baseline | BASE:INT-10 | A1, A4 | A6 objective 3 — crash matrix and reconciliation (REC-12, REC-13) |
| PASS | baseline | BASE:INT-11 | A1, A4, A2 | A6 objective 3 — unknown outcome, task-scoped recovery, crashed read (RUN-7, RUN-11, RUN-14, REC-6) |
| PASS | baseline | BASE:INT-12 | A1 | A6 objective 3 — unknown outcome, task-scoped recovery, crashed read — REC-14 terminal-run reconciliation (frozen partial row) |
| PASS | baseline | BASE:INT-13 | A4 | A6 objective 3 — unknown outcome, task-scoped recovery, crashed read (REC-1, READ-5) |
| NOT_APPLICABLE | baseline | BASE:INT-14 | A3, A6 | the frozen reference RPC server has no bounded subscriber queue; RPC-7 stays partial for the reference (L3). The real composition is proven separately. |
| PASS | baseline | BASE:INT-15 | A3, A2 | A6 objective 3 / RPC-7 / L3 — real sidecar pipe behavior (TRANS-6, TRANS-9, CANON-6) |
| PASS | baseline | BASE:INT-16 | A2 | A6 objective 2 — close frozen CANON-1c (fencing under a live writer) |
| PASS | real | REAL:INT-01 | A4 | A6 objective 3 — model/tool/approval/diff/completion integration |
| PASS | real | REAL:INT-02 | A1, A3, A2 | A6 objective 3 — second sequential run (RUN-3a, TRANS-6) |
| PASS | real | REAL:INT-03 | A1, A4 | A6 objective 3 — concurrent approvals from two clients (CMD-1..3, TOOL-5) |
| PASS | real | REAL:INT-04 | A1, A4, A3 | A6 objective 3 — cancellation at provider completion (RUN-5, PROV-2) |
| PASS | real | REAL:INT-05 | A4 | A6 objective 3 — external modification while awaiting approval (TEX-6, TEX-8) |
| PASS | real | REAL:INT-06 | A4 | A6 objective 3 — crash matrix and reconciliation (REC-7, TOOL-8) |
| PASS | real | REAL:INT-07 | A4 | A6 objective 3 — crash matrix and reconciliation (REC-1, REC-2, REC-8) |
| PASS | real | REAL:INT-08 | A4 | A6 objective 3 — crash matrix and reconciliation (REC-2, REC-9, FS-7) |
| PASS | real | REAL:INT-09 | A2, A4 | A6 objective 3 — crash matrix and reconciliation (CANON-9, CANON-10) |
| PASS | real | REAL:INT-10 | A1, A4 | A6 objective 3 — crash matrix and reconciliation (REC-12, REC-13) |
| PASS | real | REAL:INT-11 | A1, A4, A2 | A6 objective 3 — unknown outcome, task-scoped recovery, crashed read (RUN-7, RUN-11, RUN-14, REC-6) |
| PASS | real | REAL:INT-12 | A1 | A6 objective 3 — unknown outcome, task-scoped recovery, crashed read — REC-14 terminal-run reconciliation (frozen partial row) |
| PASS | real | REAL:INT-13 | A4 | A6 objective 3 — unknown outcome, task-scoped recovery, crashed read (REC-1, READ-5) |
| PASS | real | REAL:INT-14 | A3, A6 | A6 objective 3 / RPC-7 / L3 — real sidecar pipe behavior (TRANS-10, RPC-7) |
| PASS | real | REAL:INT-15 | A3, A2 | A6 objective 3 / RPC-7 / L3 — real sidecar pipe behavior (TRANS-6, TRANS-9, CANON-6) |
| PASS | real | REAL:INT-16 | A2 | A6 objective 2 — close frozen CANON-1c (fencing under a live writer) |
| NOT_RUN | real | REAL:E2E-01 | A5, A6 | no packaged Windows executable found (set NOVAADE_PACKAGED_APP or place the unsigned build under apps/*/**/win-unpacked/*.exe) |
| NOT_RUN | real | REAL:E2E-02 | A5, A6 | no packaged Windows executable found (set NOVAADE_PACKAGED_APP or place the unsigned build under apps/*/**/win-unpacked/*.exe) |
| NOT_RUN | real | REAL:E2E-03 | A5, A6 | no packaged Windows executable found (set NOVAADE_PACKAGED_APP or place the unsigned build under apps/*/**/win-unpacked/*.exe) |
| NOT_RUN | real | REAL:E2E-04 | A3, A5, A6 | no packaged Windows executable found (set NOVAADE_PACKAGED_APP or place the unsigned build under apps/*/**/win-unpacked/*.exe) |
| NOT_RUN | real | REAL:E2E-05 | A5, A6 | no packaged Windows executable found (set NOVAADE_PACKAGED_APP or place the unsigned build under apps/*/**/win-unpacked/*.exe) |
| NOT_RUN | real | REAL:E2E-06 | A5, A6 | no packaged Windows executable found (set NOVAADE_PACKAGED_APP or place the unsigned build under apps/*/**/win-unpacked/*.exe) |
| NOT_RUN | real | REAL:E2E-07 | A5, A6 | no packaged Windows executable found (set NOVAADE_PACKAGED_APP or place the unsigned build under apps/*/**/win-unpacked/*.exe) |
| NOT_RUN | real | REAL:E2E-08 | A5, A6 | no packaged Windows executable found (set NOVAADE_PACKAGED_APP or place the unsigned build under apps/*/**/win-unpacked/*.exe) |
| NOT_RUN | real | REAL:E2E-09 | A5, A6 | no packaged Windows executable found (set NOVAADE_PACKAGED_APP or place the unsigned build under apps/*/**/win-unpacked/*.exe) |
| NOT_RUN | real | E2E-PACKAGED-APP | A5, A6 | no packaged Windows executable found (set NOVAADE_PACKAGED_APP or place the unsigned build under apps/*/**/win-unpacked/*.exe) |
| PASS | baseline | BASE:PERF-01 | A6 | {"branchBytes":542705,"rows":605,"appendMs":1425,"reopenMs":35,"reportedCostBytes":543570,"reportedCostRows":606,"reportedCostDurationMs":18} |
| PASS | baseline | BASE:PERF-02 | A6, A2 | {"compileMs":21,"promptBytes":467,"promptBytesReported":467,"estimatedTokens":117,"rows":606,"resultHash":"d2312991a6f3172cb5a5488e4961161294ddfc6c08955b43d0a1e533779970d9"} |
| PASS | baseline | BASE:PERF-03 | A3, A6 | {"pid":14840,"workingSetBytes":58413056,"measuredAfterMs":750,"referenceFakes":true} |
| PASS | baseline | BASE:PERF-04 | A4, A6 | {"recoveryMs":24,"runState":"running","unresolved":0} |
| PASS | real | REAL:PERF-01 | A6 | {"branchBytes":542705,"rows":605,"appendMs":1358,"reopenMs":29,"reportedCostBytes":543570,"reportedCostRows":606,"reportedCostDurationMs":28} |
| PASS | real | REAL:PERF-02 | A6, A2 | {"compileMs":26,"promptBytes":467,"promptBytesReported":467,"estimatedTokens":117,"rows":606,"resultHash":"4ecc2151d7347de95efa77f70868cbac806dfd31299e0fc33c89d17fa75a1a9a"} |
| PASS | real | REAL:PERF-03 | A3, A6 | {"pid":4216,"workingSetBytes":47702016,"measuredAfterMs":750,"referenceFakes":false} |
| PASS | real | REAL:PERF-04 | A4, A6 | {"recoveryMs":25,"runState":"running","unresolved":0} |
| PASS | static | TRACEABILITY-REPORT | A6 | 153 frozen row(s); 10 partial/uncovered recorded; 103 verified by real evidence; 0 failed |

