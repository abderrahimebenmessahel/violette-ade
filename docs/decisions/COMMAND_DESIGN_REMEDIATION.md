# Command Design Remediation — 2.1.0 Proposal

- **Status:** Design remediation complete for review; contract not frozen, no
  product implementation.
- **Baseline:** `docs/agent-command-v0.5.0-design` at `7a29baf` (review
  [COMMAND_CONTRACT_REVIEW](COMMAND_CONTRACT_REVIEW.md),
  [COMMAND_ADJUDICATIONS](COMMAND_ADJUDICATIONS.md)).
- **Updated documents:**
  [ADR-0006](../adr/ADR-0006-agent-command-execution.md),
  [CONTRACT_2_1_0_PROPOSAL](../contracts/CONTRACT_2_1_0_PROPOSAL.md),
  [COMMAND_TOOL_INTERFACE](../integration/COMMAND_TOOL_INTERFACE.md),
  [COMMAND_OPEN_QUESTIONS](../contracts/COMMAND_OPEN_QUESTIONS.md).
- **Draft schemas:** `docs/contracts/proposals/v2.1/` (`common`, `command`,
  `event`, `errors`, `ports`, `index.json`).
- **Binding answer:** **Yes — 2.1.0 is additive-safe now, per this remediation**
  (run-scoped versioning with legacy constants, frozen v2 schemas/suites,
  split-lock execution, and validated draft v2.1 schemas).

## Schema validation evidence

Validation used repository Ajv `8.17.1` (`Ajv2020`, `AllErrors`, `strict:true`)
against a temporary mirror containing the frozen
`packages/contracts/schemas/v2/` and
`docs/contracts/proposals/v2.1/` files under sibling `v2/` and `v2.1/`
directories, so relative references (`../v2/event.schema.json`,
`common.schema.json`, `event.schema.json`) resolve exactly as they will under
`packages/contracts/schemas/`.

**Strict compile:** all five v2.1 schema documents compiled
(`common.schema.json`, `command.schema.json`, `event.schema.json`,
`errors.schema.json`, `ports.schema.json`) together with the frozen v2
schemas; `index.json` parsed as JSON with `contractVersion: "2.1.0"`,
`rpcProtocolVersion: "2.0"`, `canonVersion: "2.0.0"`, `toolNames` 4,
`mutatingToolNames` 3, 31 event types, 7 command types.

**Boundary assertions:** **54 passed / 0 failed** across:

- version separation: v2 accepts a canonical `2.0.0` `user.message` and rejects
  `2.1.0`; v2.1 accepts `2.1.0` and rejects `2.0.0`;
- command proposal/result separation: v2 rejects `tool.proposed(command)` and
  `command.tool.propose(command)`, v2.1 accepts both; v2.1 accepts
  `tool.proposed`, `tool.finished(command)` (exit 7), `tool.failed(command,
  COMMAND_TIMEOUT)`, and `tool.outcome_unknown(kill_failed)`; v2.1 rejects
  `tool.finished(command)` missing `command` or with `content_hash`, and v2
  rejects the command fields;
- event-payload exactness: v2.1 rejects non-command `tool.finished` with
  `process_exit_observed` or a non-null `command` summary and rejects
  non-command `tool.failed` with a command summary; it accepts the legacy
  `read_completed` result and a null `command` placeholder; v2.1 rejects
  `tool.progress` extensions on v2 and accepts them on v2.1;
- single-line command validation: accepts TAB; rejects CR, LF, NUL, ESC, DEL,
  U+200F, U+061C, U+202E, U+2066, U+2060 with `INVALID_PARAMS`-grade schema
  rejection;
- runtime-scoped events: v2 accepts 2.0.0 `runtime.started`; v2.1 rejects
  `runtime.started` in a 2.1.0 envelope;
- versions/provenance: v2.1 `proposalCore` accepts a 2.1.0 command proposal and
  rejects 2.0.0 command/read proposals; v2.1 `storedProposal` accepts 2.1.0 and
  rejects a 2.0.0 contractVersion; v2 rejects the command proposal; the v2.1
  `compileResult` rejects provenance `contractVersion: "2.1.0"`;
- mixed version: v2.1 `canonSnapshot` accepts a branch containing one 2.0.0 row
  and one 2.1.0 row; v2.1 `canonRow` accepts the mixed envelope union.

The draft schemas were tightened during this verification: `proposalCore` and
`storedProposal` use `contractVersion: const "2.1.0"` (not a `2.0.0`/`2.1.0`
enum), and non-command `tool.finished`/`tool.failed` payloads may only carry a
null `command` placeholder. The earlier missing `"type": "object"` strict-mode
fix in the runtime-scoped `not` subschema is retained. No frozen v2 file was
modified.

### Renamed-tree probe re-run (2026-12-23)

After porting this design to the renamed Violette ADE tree (`docs/agent-command-v2.1`),
the committed throwaway probe at
`packages/conformance-command-proposal/probe.mjs` was updated to load the frozen
`packages/contracts/schemas/v2/` files and the renamed draft files under
`docs/contracts/proposals/v2.1/` into a temporary sibling `v2/`/`v2.1/` mirror,
strict-compile all ten schemas with repository Ajv 8.17.1 (`Ajv2020`, `AllErrors`,
`strict:true`), validate `docs/contracts/proposals/v2.1/index.json`, and run the
boundary assertions against the renamed identifiers.

- Command: `node packages/conformance-command-proposal/probe.mjs`
- Result: **54 passed / 0 failed**; `strictCompile: true`; index metadata
  `contractVersion: "2.1.0"`, `rpcProtocolVersion: "2.0"`, `canonVersion: "2.0.0"`,
  4 tools, 3 mutating tools, 31 event types, 7 command types.
- Renamed identifiers exercised: `$defs/violetteError`,
  `kind: "violette.tool-proposal"`, and titles `Violette ADE ...`; the frozen v2
  proposal kind remains `violette.tool-proposal`.
- No `packages/contracts`, `packages/conformance`,
  `tests/fixtures/wire-neutrality-baseline.json` or production code was
  modified. `docs/contracts/proposals/v2.1/**` is a new `docs/contracts`
  addition and will appear as an addition to the wire-neutrality baseline until
  the freeze task regenerates it.

---

## Finding disposition

| ID | Status | What changed / exact section |
|---|---|---|
| **CR-01** Split-lock cancellation | **FIXED** | ADR-0006 §4.2 (split-lock transaction for all tools, cancel algorithm, precedence, duplicate cancel, kill failure, timeout includes ≤5 s grace); CONTRACT_2_1_0_PROPOSAL §3 (split-lock summary, cancel precedence); COMMAND_TOOL_INTERFACE §3.1 (`ToolGateway.begin`, `signal?: AbortSignal`, `ToolRunOutcome`) and §3.3 (cancel/timeout rules); ADR §6.2 CMD-V04/V05/V16. |
| **CR-02** Run version threading | **FIXED** | ADR §2.1 and §4.2; Proposal §1.3 (`SidecarServer` forwards `envelope.schemaVersion`, `RuntimeCore.startTask`/methods accept `contractVersion`, run-stored stamping, `toolDefinitionsForRun`, provider-call validation before frames); Interface §3.2 (exact host/runtime API deltas) and §3.2 Session initialize; CMD-V14/V16. |
| **CR-03** Legacy constants / frozen suite / Compile | **FIXED** | ADR §2, §2.1 and §6.3; Proposal §1.2 (legacy `CONTRACT_VERSION`/`TOOL_NAMES`/`TOOL_DEFINITIONS` unchanged, versioned new exports), §1.5 (frozen 2.0.0 conformance/compile suites unchanged; new `packages/conformance-2.1` suite with its own count gate; `packages/compile/src/compiler.ts` uses compile-format-local `COMPILE_PACKET_VERSION = "2.0.0"`, byte-identical output, tests unchanged), §6/§7 (frozen-file list/compile row/baseline), §8; Interface §1, §3.2, §7; CMD-V14. |
| **HI-01** Mixed-version snapshot/Compile | **FIXED** | Draft `ports.schema.json` `canonSnapshot.rows` oneOf `../v2/event.schema.json` | `event.schema.json`; draft `errors.schema.json` canonRow envelope oneOf; Proposal §4.4/§1.5; ADR §2/§6; validation evidence above; CMD-V16 includes mixed snapshot. |
| **HI-02** Command provider projection | **FIXED** | ADR §4.4 (4 KiB projection must include exitCode/termination/timeout/durationMs/signal + redacted stdout/stderr excerpts; summary content-free); Proposal §6 non-frozen list adds `packages/runtime-core/src/provider/tool-result.ts`; Interface §4.1 projection rule; CMD-V01/V03/V08/V16. |
| **HI-03** Reconciliation cleanup/evidence on cwd | **FIXED** | ADR §4.5 (no temp file/hash evidence; never call observedContentHash/tempPresent/cleanupTemp; targetPath=cwd evidence only); Interface §4.1; Proposal §6 `skeleton-composition/gateway.ts`/`execution` changes; CMD-V06/V07/V16. |
| **HI-04** Exit/status/gateway mapping | **FIXED** | ADR §4.3 exact outcome table (any shell exit incl. non-zero → `tool.finished`/`succeeded`/`process_exit_observed`/exitCode); timeout/cancel/spawn/post-start INTERNAL_ERROR → `tool.failed`; kill failure → `tool.outcome_unknown`; ADR §6.1 non-zero display; Proposal §3/§4.3; Interface §2, §4.1, §4.2, §6.1; CMD-V01/V03/V15/V16. |
| **HI-05** Policy/oracle approval | **FIXED** | ADR §3 (policy approval hard-forbidden for command → `TOOL_NOT_APPROVED` reason `command_requires_user_approval`; `AgentLoopOptions.approve` not used); Proposal §3; Interface §3.2; CMD-V15 includes policy-approval negative test. |
| **HI-06** Windows quoting/control characters | **FIXED** | ADR §4.1 (single-line reject set + exact Windows argv recipe/golden fixtures and POSIX argv); Proposal §2.2 (regex/pattern); Interface §1/§4.1; ADR §1.3 risk card single-line; CMD-V16 quoting/control/operand tests. |
| **HI-07** DoS non-claim | **FIXED** | ADR §5 and §9 (no CPU/memory/disk/fork quotas, explicit non-claim; iteration/batch bounds; 2 GiB disk warning on output blobs); approval-card risk notice in ADR §1.3/Interface §6 includes no-quota wording; Proposal §6/§8; CMD-V10/V16. |
| **HI-08** Exact schema delta | **FIXED** | Draft `docs/contracts/proposals/v2.1/**` generated and strict-Ajv validated (54/54 boundary probes); Proposal §4.1–4.6 exact deltas (common envelope consts, command conditions, verification condition, runtime-scoped rejection, `proposalCore`/`storedProposal` const `"2.1.0"`, non-command payload constraints, mixed snapshot, errors/ports); validation evidence above. |
| **MD-01** Line-ending digest/baseline | **FIXED** | Proposal §7/§8 step 3: `wire-neutrality.ts` hashes canonical LF bytes (or git blobs), regenerate baseline; canonical LF v2 digest assertion remains `a8da…`; ADR §2.1; validation notes LF digest vs Windows CRLF mismatch resolved by normalization. |
| **MD-02** Proposal reader trust boundary | **FIXED** | ADR §5 (backend-only selected-task session, SHA-256 ref validation, never wire/Automation); Interface §5 adds `sessionTaskId` and no caller `taskId`; Proposal §1.3/§6; CMD-V12/trust test. |
| **MD-03** Orphan task-start receipt version | **FIXED** | ADR §2.1; Proposal §1.3 (receipt row `schemaVersion` recovery fallback when no `run.started`); Interface §3.2; tests CMD-V16. |
| **MD-04** Client SDK / initialize negotiation | **FIXED** | Proposal §1.4/§6 and §7 non-frozen surface add `packages/client-sdk/src/client.ts`; Interface §3.2/§7; ADR §2.1; CMD-V14/V16 two-session/2.0.0 client tests. |
| **MD-05** Timeout/cancel/blob-persistence semantics | **FIXED** | ADR §4.3/§4.4 exactly maps timeout/cancel/spawn/post-start INTERNAL_ERROR to `tool.failed`, kill failure to `outcome_unknown`, `sideEffectPossible`/`stage`, null blobs with known summary for persistence failure; Proposal §3/§5; Interface §2/§4.1/§4.2; CMD-V03/V04/V16. |
| **MD-06** Mixed-version peer coexistence | **REJECTED_WITH_REASON** | Mixed-version subscriptions on one task are unsupported in v0.5.0 (accepted non-claim per binding manager decision 11). Remediation documents it in ADR §2.1/§9, Proposal §1.3/§8, and COMMAND_OPEN_QUESTIONS: the app always negotiates `LATEST_CONTRACT_VERSION` (2.1.0); a 2.0.0 session stays on 2.0.0 runs and sees only 2.0.0 rows; receiving a 2.1.0 row on a 2.0.0 session is out of contract (current shell fails closed through its unsupported-version path; no typed protocol error or reinitialize promise). Per-session event filtering would conflict with contiguous `seq`/replay semantics and is not added. |
| **MD-07** Verification plan gaps | **FIXED** | ADR §6.2 expanded to CMD-V01..V16 with preflight rejection before `tool.started`, split-lock cancel matrix, timeout race/duplicate/kill failure, no run-work event after run.cancelled except REC-14 post-terminal `tool.reconciled`, no post-terminal command receipts, non-zero exit, blob persistence failure, pipe backpressure, quoting/control/bidi, env variants, task disk metric/archive retention including command blobs, mixed snapshot + Compile over a one-2.0.0-row/one-2.1.0-row branch, strict v2.1 schema probes, frozen 2.0.0 suite compatibility, and real JSON-RPC/provider/execution versioned-gate checks. Proposal §1.5; Interface §8. |
| **LO-01** Unresolved `$ref`/length mismatch | **FIXED** | Draft `common.schema.json` defines `commandToolArguments` inline; `TOOL_DEFINITIONS_2_1_0` uses inline parameters (Proposal §2.2, Interface §1); docs state schema `maxLength` is code-point upper bound and runtime enforces UTF-8 bytes. |
| **LO-02** Schema runtime rule/timeout race | **FIXED** | Draft `event.schema.json` top-level rule rejects runtime-scoped event types in 2.1.0 envelopes; validation pass confirms 2.1.0 `runtime.started` rejected and 2.0.0 accepted. ADR §4.2/§4.3 and Proposal §3 define first-terminal-wins/timeout-vs-cancel precedence; CMD-V16. |

**Counts:** 19 FIXED; 1 REJECTED_WITH_REASON (`MD-06`, explicit non-claim per
manager decision 11).

## Adjudication disposition

| Ruling | Status | Evidence / changed section |
|---|---|---|
| **(a) Fixed shell only** | **FIXED / CONFIRMED** | ADR §4.1 fixes `cmd.exe /d /s /c` and `/bin/sh -c`, no config; exact Windows argv recipe + golden fixtures address HI-06. Proposal §2.2/§1; Interface §1/§4.1; CMD-V16. Future shell configurability remains deferred in COMMAND_OPEN_QUESTIONS. |
| **(b) No env/credential injection** | **FIXED / CONFIRMED WITH PRECISE WORDING** | ADR §4.1/§5 and Interface §4.1 state “no runtime/provider/automation secrets in child environment” and that user files/credential stores remain reachable; expanded negative tests include `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`, `npm_config_*`, `SSH_AUTH_SOCK`, `GPG_AGENT_INFO`, `NODE_OPTIONS`, Windows case variants (CMD-V10). |
| **(c) Raw output retention/no GC/disk warning** | **FIXED (binding, no longer open)** | ADR §4.4/§5 makes raw stdout/stderr blobs task-local, kept on archive, counted in task disk metric (includes blobs), covered by 2 GiB soft warning, never auto-deleted/no GC; verified existing `apps/ade/packages/ade-shell/src/node/tasks/metrics.ts` walks `blobs/` into `disk.blobBytes`/`totalBytes` and `TaskMetricsCache.measure` totals include it; approval/UI and proposal §6/§8 reflect it; CMD-V08 asserts it. COMMAND_OPEN_QUESTIONS lists further retention changes as deferred, non-blocking. |
| **(d) Fixed timeout bounds** | **FIXED / CONFIRMED** | ADR §4.2/§4.3 and Proposal §2.2/§4.6 keep 1 s–600 s/default 120 s, wall-clock covers spawn→tree reaped including bounded ≤5 s kill grace; timeout-vs-cancel race uses actual terminator; CMD-V03/V04/V16. Timeout configurability deferred. |
| **Q1/Q2 product questions (shell/env configurability)** | **FIXED as v0.5.0 fixed; deferred** | (a)/(b) above and COMMAND_OPEN_QUESTIONS; no configurability in v0.5.0. |
| **Q3 output retention** | **FIXED (binding)** | (c) above; ADR §4.4/§5, CMD-V08; no GC in v0.5.0. |
| **Q4 timeout configurability** | **FIXED as v0.5.0 bounds; deferred** | (d) above; COMMAND_OPEN_QUESTIONS. |
| **Q5 cancellation architecture** | **FIXED (CR-01)** | ADR §4.2, Interface §3.1/§3.3, Proposal §3; split-lock transaction, host `signal`, cancel precedence. |
| **Q6 mixed-version Compile** | **FIXED (HI-01)** | Draft `canonSnapshot.rows` union; ADR §2/§6.2; Proposal §1.5/§4.4; CMD-V16 mixed Compile test. |
| **Q7 non-zero exit status** | **FIXED (HI-04)** | ADR §4.3 outcome table; Interface §4.1/§4.2; any exit including non-zero is `tool.finished`/`succeeded` with `exitCode`. |
| **Q8 command approval oracle** | **FIXED (HI-05)** | ADR §3; Interface §3.2; Proposal §3; policy/`AgentLoopOptions.approve` hard-forbidden for command; CMD-V15. |
| **Q9 approval equivalence/control characters** | **FIXED (HI-06)** | ADR §4.1 single-line rejection + exact Windows/POSIX argv + shown==executed tests; Proposal §2.2/§4.1; CMD-V16. |
| **Q10 DoS/resource exhaustion** | **FIXED (HI-07)** | ADR §5/§9 non-claim + approval-card risk notice; bounded per-command output/iteration; 2 GiB disk warning includes blobs; CMD-V08/V16. |
| **Q11 proposal-blob trust boundary** | **FIXED** | Interface §5 changes reader input to backend-supplied `sessionTaskId`, validates SHA-256 `proposalRef`, task-local only, never JSON-RPC/Automation; ADR §5. |
| **Q12 cross-version coexistence** | **FIXED AS NON-CLAIM** | ADR §2.1/§9, Proposal §1.3/§8, COMMAND_OPEN_QUESTIONS; mixed-version subscriptions unsupported in v0.5.0; app negotiates 2.1.0, 2.0.0 session stays on 2.0.0 runs/rows, 2.1.0 row on 2.0.0 session is out of contract (shell fails closed; no typed error/reinitialize promise) (see MD-06 rejection). |

## Open questions

[COMMAND_OPEN_QUESTIONS.md](../contracts/COMMAND_OPEN_QUESTIONS.md) ends with
**no blocking questions**. Only deferred future items remain: shell
configurability, per-command env/credential injection, timeout configurability,
future blob retention/GC changes, and a future raw-output viewer.

## Remaining implementation constraints

This remediation is design/schema only. Implementation must still create the
split-lock host transaction, command executor, projection, UI, new 2.1 suite,
and runtime integration exactly as specified; the frozen v2 files and the
frozen 2.0.0 suites must remain untouched. The draft schema files are not yet
copied to `packages/contracts/schemas/v2.1/` and the contract is not frozen.

## Acceptance review fix disposition (2026-12-24)

| Finding | Status | Exact fix evidence |
|---|---|---|
| **ACC-01** Split-lock `begin` preflight rejection | **FIXED** | ADR-0006 §4.1 (command pre-spawn cwd/preflight rejection no `tool.started`), §4.2 step 1 (`begin` rejected → `tool.failed` from `approved`, stage `preflight`, `sideEffectPossible:false`; started path; thrown mismatches), §4.3 outcome table; Proposal §3 split-lock steps; Interface §3.1 (`ToolBeginResult` discriminated `started`/`rejected`, `ToolBeginStarted`/`ToolBeginRejected`) and §3.2 transaction; CMD-V14/V16 preflight assertions. |
| **ACC-02** Versioned gates across host/provider/execution | **FIXED** | ADR-0006 §2.1 and §4.2; Proposal §1.3 (SidecarServer `isToolNameForVersion` gate, provider raw-name parsing, execution verification/normalization), §2.1, §6 non-frozen surface (`provider/openai-stream.ts`, `provider/openai-compatible.ts`, `execution/proposal.ts`/`gateway.ts`); Interface §3.2; CMD-V14/V16 JSON-RPC/provider/execution assertions. |
| **ACC-03** Stream-frame run versioning and progress publisher | **FIXED** | ADR-0006 §2.1 (all stream frames stamped with run version), §4.2 step 2 (runtime `CommandProgressSink` bound to `(runId, toolCallId, run version)`, runtime builds `tool.progress` StreamFrame, executor/gateway never construct frames), §6.2 CMD-V08; Proposal §1.3 stream-frame bullet, §3 split-lock step 2, §4.1; Interface §3.1 `CommandProgressSink`/`run(signal, progress?)`, §3.2 stream-frame bullet, §4 progress-handoff paragraph; CMD-V08/V16. |
| **ACC-04** Post-terminal event rule qualification | **FIXED** | ADR-0006 §4.2 cancellation algorithm step 4 and precedence bullets, §4.3 kill-failure bullet, §6.2 CMD-V04/V16; Proposal §3 cancel paragraph; Interface §3.3 post-terminal rule/tests; REC-14/erratum 2.0.1 post-terminal `tool.reconciled` exception; cancel command receipts appended before `run.cancelled`, no post-terminal command receipts, duplicate/replayed cancels after terminal emit no durable events. |
| **ACC-05** Mixed-version subscription non-claim narrowed | **FIXED** | ADR-0006 §2.1, §6.3, §9; Proposal §1.3, §1.4, §8; COMMAND_OPEN_QUESTIONS binding table; Interface §7; CMD-V14; remediation MD-06/Q12 rows above. Unsupported in v0.5.0; app negotiates `LATEST_CONTRACT_VERSION` (2.1.0); 2.0.0 session stays on 2.0.0 runs/rows; 2.1.0 row on 2.0.0 session out of contract (shell fails closed; no typed error/reinitialize promise). |
