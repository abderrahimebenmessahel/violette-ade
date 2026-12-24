# Command Design Acceptance Fixes — Contract 2.1.0

- **Date:** 2026-12-24
- **Design branch:** `docs/agent-command-v2.1` (baseline `8771b18`, with
  [COMMAND_DESIGN_ACCEPTANCE](COMMAND_DESIGN_ACCEPTANCE.md) merged from
  `review/command-v2.1-acceptance` at `b7f31f3`, merge commit `59f2921`).
- **Scope:** targeted design/documentation fixes for ACC-01..ACC-05 from the
  independent acceptance review. Design only; no product implementation and no
  contract freeze.
- **Updated documents:**
  [ADR-0006](../adr/ADR-0006-agent-command-execution.md),
  [CONTRACT_2_1_0_PROPOSAL](../contracts/CONTRACT_2_1_0_PROPOSAL.md),
  [COMMAND_TOOL_INTERFACE](../integration/COMMAND_TOOL_INTERFACE.md),
  [COMMAND_OPEN_QUESTIONS](../contracts/COMMAND_OPEN_QUESTIONS.md),
  [COMMAND_DESIGN_REMEDIATION](COMMAND_DESIGN_REMEDIATION.md).
- **Draft schemas/probe:** no schema or probe change was needed; the existing
  draft schemas already encode the v2.1 `streamFrame.schemaVersion` const and
  `tool.progress` payload fields, and the existing 54 boundary assertions
  remain current.

## ACC disposition

| Finding | Severity | Status | Exact section references |
|---|---|---|---|
| **ACC-01** Split-lock `begin` preflight rejection before `tool.started` | HIGH | **FIXED** | ADR-0006 §4.1 (command cwd/preflight rejection: `tool.failed`, `stage:"preflight"`, `sideEffectPossible:false`, no `tool.started`; spawn failure remains post-started `stage:"pre_start"`), §4.2 step 1 (discriminated `begin` result; `rejected` → `tool.failed` from `approved` with existing error mapping/no controller/no `tool.started`; `started` → `tool.started`, abort controller, release lock; thrown approval/proposal mismatches stay thrown with no tool event), §4.3 outcome table (command pre-spawn rejection row), §6.2 CMD-V14/V16; Proposal §3 split-lock steps 1/3; Interface §3.1 (`ToolBeginStarted`/`ToolBeginRejected`/`ToolBeginResult`, `ToolGateway.begin`) and §3.2 RuntimeCore transaction steps 1/3–4; `COMMAND_DESIGN_REMEDIATION.md` acceptance disposition table. Frozen 2.0.0 STALE_BASE/crash preflight expectations (zero `tool.started`, `tool.failed` `stage:"preflight"`) are explicitly preserved in CMD-V14/V16. |
| **ACC-02** Versioned gates across SidecarServer, provider parsers, and execution | HIGH | **FIXED** | ADR-0006 §2.1 (SidecarServer proposal gate/command handlers use addressed run version + `isToolNameForVersion`; 2.1.0 accepts `command.tool.propose(command)`, 2.0.0 rejects `TOOL_NOT_ALLOWED` with no row; provider stream parsing raw names + runtime allowed-set validation; execution `verifyStoredProposal`/`normalizeArguments`/`gateway.ts` use proposal/ToolScope version, `isToolNameForVersion`, `isMutatingTool`, `requiresBaseContentHash`, `normalizeCommandCwd`, command `baseContentHash:null`, no legacy `CONTRACT_VERSION` comparison), §4.2; Proposal §1.3, §2.1, §6 Non-frozen implementation surface (adds `runtime-core/src/provider/openai-stream.ts`, `openai-compatible.ts`, and execution gateway/proposal obligations), §6 contracts `src/ports/tool-gateway.ts`; Interface §3.2; CMD-V14/V16 real JSON-RPC/provider/execution assertions. |
| **ACC-03** Stream-frame run-version stamping and command progress publisher | HIGH | **FIXED** | ADR-0006 §2.1 (every `provider.delta`/`provider.tool_call`/`tool.progress` frame stamped with run version; `startTurn`/frame builders receive run version), §4.2 step 2 (runtime `CommandProgressSink` bound to `(runId, toolCallId, run version)` supplied to `run(signal, progress?)`; executor emits redacted `CommandProgressChunk`; runtime builds `tool.progress` StreamFrame with `durable:false` and `schemaVersion = run.contractVersion` and publishes via existing stream hub; executor/gateway never construct StreamFrames), §4.4 progress-frame row, §6.2 CMD-V08/V14/V16; Proposal §1.3 stream-frame bullet, §3 split-lock step 2, §4.1, §6; Interface §3.1 `CommandProgressSink` and `run(signal, progress?)`, §3.2 stream-frame bullet, §4 `CommandProgressChunk`/`CommandExecutionRequest.onProgress` + normative Progress handoff paragraph, §8; CMD-V08/V16. |
| **ACC-04** Post-terminal event rule qualification | MEDIUM | **FIXED** | ADR-0006 §4.2 cancellation algorithm step 4 and precedence bullets (no run-work `provider.*`/`tool.*`/`run.*` event after terminal run event except REC-14/erratum 2.0.1 post-terminal `tool.reconciled`; command receipts appended before `run.cancelled`; no post-terminal command receipts; duplicate/replayed cancels after terminal emit no durable events), §4.3 kill-failure bullet, §6.2 CMD-V04/V16; Proposal §3 cancel paragraph; Interface §3.3 post-terminal rule and tests; `COMMAND_DESIGN_REMEDIATION.md` ACC disposition. |
| **ACC-05** Mixed-version subscription non-claim narrowed | MEDIUM | **FIXED** | ADR-0006 §2.1, §6.3, §9 (mixed-version subscriptions unsupported in v0.5.0; app negotiates `LATEST_CONTRACT_VERSION` 2.1.0; 2.0.0 session stays on 2.0.0 runs and sees only 2.0.0 rows; receiving a 2.1.0 row on a 2.0.0 session is out of contract — current shell fails closed via unsupported-version path; no typed protocol error or reinitialize promise); Proposal §1.3, §1.4, §8; COMMAND_OPEN_QUESTIONS binding table; Interface §7; CMD-V14; `COMMAND_DESIGN_REMEDIATION.md` MD-06/Q12 rows and ACC disposition. |

## Validation evidence

- **Ajv boundary probe re-run on the renamed tree:** command
  `node packages/conformance-command-proposal/probe.mjs`.
  - Result: **strictCompile: true**, **54 passed / 0 failed**.
  - Index metadata: `contractVersion: "2.1.0"`, `rpcProtocolVersion: "2.0"`,
    `canonVersion: "2.0.0"`, 4 tools, 3 mutating tools, 31 event types, 7
    command types.
  - No schema draft changed in this fix pass; the existing 54 boundary
    assertions (including v2.1 `streamFrame` const/extension checks) remain
    valid and unchanged.
- **Doc-reference check:** all cited `path:line` references in the changed docs
  and acceptance/fixes documents resolve to existing files and in-range line
  numbers.
- **Leftover identifier scan:** no pre-rename identifiers in the changed design
  documents, draft schemas, or probe package; no old identifiers introduced by
  this fix pass.
- **Unmodified protected artifacts:** no production/runtime/app package, frozen
  contract/schema, wire-neutrality baseline, CI file, or
  `docs/decisions/COMMAND_DESIGN_ACCEPTANCE.md` was modified.
