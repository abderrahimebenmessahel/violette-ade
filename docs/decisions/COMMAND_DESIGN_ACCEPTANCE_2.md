# Command Design Re-Acceptance — Contract 2.1.0 (Post-ACC Fixes)

- **Review type:** independent re-acceptance review of the targeted fixes for
  ACC-01..ACC-05.
- **Review branch:** `review/command-v2.1-acceptance-2` from
  `docs/agent-command-v2.1` at `958caaf`.
- **Design baseline:** `docs/agent-command-v2.1` tip `958caaf`
  (`59f2921` merge of `review/command-v2.1-acceptance` carrying
  `COMMAND_DESIGN_ACCEPTANCE.md`, plus `958caaf` ACC fixes).
- **Documents/schemas/probe reviewed:**
  [COMMAND_DESIGN_ACCEPTANCE](COMMAND_DESIGN_ACCEPTANCE.md),
  [COMMAND_DESIGN_ACCEPTANCE_FIXES](COMMAND_DESIGN_ACCEPTANCE_FIXES.md),
  ADR-0006, CONTRACT_2_1_0_PROPOSAL, COMMAND_TOOL_INTERFACE,
  COMMAND_OPEN_QUESTIONS, COMMAND_DESIGN_REMEDIATION,
  `docs/contracts/proposals/v2.1/**`, and
  `packages/conformance-command-proposal/probe.mjs`.
- **Scope:** verify each ACC closure in binding text/drafts; rerun validation;
  report only findings claimed fixed but not fixed, new internal
  contradictions, and blocking open questions.

## Verdict

**FREEZE_2_1_0_READY**

ACC-01..ACC-05 are closed in the binding text and remain consistent with the
draft v2.1 schemas and the frozen 2.0.0 constraints. No remaining
claimed-but-unfixed finding, new internal contradiction, or blocking open
question was found.

## Severity summary

| Severity | Count |
|---|---:|
| Critical | 0 |
| High | 0 |
| Medium | 0 |
| Low | 0 |
| **Total** | **0** |

## ACC closure verification

| Finding | Status | Verification |
|---|---|---|
| **ACC-01** Split-lock `begin` preflight rejection | **CLOSED** | Interface §3.1 defines discriminated `ToolBeginStarted` (`started` + `run(signal, progress?)`) / `ToolBeginRejected` (`error`, `stage:"preflight"`, `sideEffectPossible:false`) / `ToolBeginResult`; ADR §4.2 step 1 and Proposal §3 split-lock step 1 specify the rejected path appends `tool.failed` from `approved` with existing error mapping, no `tool.started`, no controller, while thrown approval/proposal mismatches remain thrown with no tool event; ADR §4.1/§4.3 map command pre-spawn cwd/preflight rejection to this path and keep spawn failure post-started `stage:"pre_start"`; CMD-V14/V16 preserve frozen STALE_BASE/crash preflight expectations (zero `tool.started`, `stage:"preflight"`); cancellation ordering remains unchanged (cancel waits terminal tool event and owns `run.cancelled`). |
| **ACC-02** Versioned gates across host/provider/execution | **CLOSED** | ADR §2.1, Proposal §1.3/§2.1/§6, and Interface §3.2 require SidecarServer proposal gate/command handlers to use addressed run version + `isToolNameForVersion` (2.1.0 accepts `command.tool.propose(command)`, 2.0.0 rejects `TOOL_NOT_ALLOWED` with no row); provider parsers (`openai-stream.ts` and any other parser) parse raw names and defer validation to `toolDefinitionsForRun(run.contractVersion)` before any frame; execution `verifyStoredProposal`/`normalizeArguments`/`gateway.ts` use proposal/ToolScope version, `isToolNameForVersion`, `isMutatingTool`, `requiresBaseContentHash`, `normalizeCommandCwd`, command `baseContentHash:null`, no legacy `CONTRACT_VERSION` comparison; Proposal §6 non-frozen surface lists SidecarServer, `provider/openai-stream.ts`, `provider/openai-compatible.ts`, and execution gateway/proposal files; CMD-V14/V16 assert JSON-RPC, provider, and execution 2.1/2.0 behavior. |
| **ACC-03** Stream-frame versioning and progress hand-off | **CLOSED** | ADR §2.1/§4.2/§4.4, Proposal §1.3/§3/§4.1/§6, and Interface §3.1/§3.2/§4 require every `provider.delta`/`provider.tool_call`/`tool.progress` frame stamped with run `contractVersion` (`startTurn`/frame builders receive run version); `CommandProgressSink` is bound to `(runId, toolCallId, run.contractVersion)` and passed via `begin.run(signal, progress?)`; gateway wires `CommandExecutionRequest.onProgress`; executor emits redacted `CommandProgressChunk` only; runtime builds `tool.progress` `StreamFrame` (`durable:false`, `schemaVersion = run.contractVersion`, payload `{message,toolCallId,channel,chunkSeq}`) and publishes via existing stream hub; executor/gateway never construct StreamFrames. CMD-V08/V16 assert the exact frame/version behavior; v2.1 schema/probe already validate the `streamFrame` const and `tool.progress` extension. |
| **ACC-04** Qualified terminal-run event rule | **CLOSED** | ADR §4.2 step 4/precedence and §4.3, Proposal §3, Interface §3.3, and CMD-V04/V16 forbid run-work `provider.*`/`tool.*`/`run.*` events after a terminal run event with the explicit frozen REC-14/erratum 2.0.1 exception for post-terminal `tool.reconciled` on a task-scoped unresolved outcome; cancel command receipts are completed before `run.cancelled`, no command receipt is emitted post-terminal, and duplicate/replayed cancels after terminal emit no durable events; kill-failure cancelling-run reconciliation is aligned with the exception. |
| **ACC-05** Narrowed mixed-version subscription non-claim | **CLOSED** | ADR §2.1/§6.3/§9, Proposal §1.3/§1.4/§8, COMMAND_OPEN_QUESTIONS, Interface §7, CMD-V14, and the remediation MD-06/Q12 rows state mixed-version subscriptions are unsupported in v0.5.0; the app negotiates `LATEST_CONTRACT_VERSION` (2.1.0); a 2.0.0 session stays on 2.0.0 runs and sees only 2.0.0 rows; receiving a 2.1.0 row on a 2.0.0 session is out of contract (current shell fails closed through its unsupported-version path; no typed protocol error or reinitialize promise). No stale typed-rejection/reinitialize claim remains in the design documents. |

## Validation evidence

- **Probe re-run on design tip:** `node packages/conformance-command-proposal/probe.mjs`
  → `strictCompile: true`, **54 passed / 0 failed**, index metadata
  `contractVersion:"2.1.0"`, `rpcProtocolVersion:"2.0"`,
  `canonVersion:"2.0.0"`, 4 tools, 3 mutating tools, 31 event types, 7 command
  types.
- **Draft schemas:** `docs/contracts/proposals/v2.1/**` is byte-identical from
  `8771b18` through the design tip (`git diff --stat` empty); no schema
  regression introduced by the ACC fixes.
- **Doc-reference check:** all cited `path:line` references in the changed docs
  and acceptance/fixes documents resolve; 18 entries checked, 0 bad.
- **Leftover identifier scan:** clean for old pre-rename identifiers in the
  changed design docs, draft schemas, and probe package.
- **Open questions:** `COMMAND_OPEN_QUESTIONS.md` reports no blocking
  questions; only binding v0.5.0 decisions and labeled deferred future items
  remain.

## Recommendation

**FREEZE_2_1_0_READY**
