# Command Design Acceptance — Contract 2.1.0 (Post-Remediation, Renamed Tree)

- **Review type:** bounded independent acceptance review of the remediated
  contract 2.1.0 command-tool design after the Violette ADE rename.
- **Review branch:** `review/command-v2.1-acceptance` from
  `docs/agent-command-v2.1` at `8771b18`.
- **Design baseline:** `docs/agent-command-v2.1` (`8771b18`), which carries the
  remediated design at `44e5cda` and the rename port at `8771b18`.
- **Documents/schemas reviewed:** ADR-0006, CONTRACT_2_1_0_PROPOSAL,
  COMMAND_TOOL_INTERFACE, COMMAND_DESIGN_REMEDIATION, COMMAND_OPEN_QUESTIONS,
  COMMAND_CONTRACT_REVIEW, COMMAND_ADJUDICATIONS,
  `docs/contracts/proposals/v2.1/**`, and the frozen runtime/host/execution/
  conformance code paths they reference.
- **Scope:** release-blocking regressions, findings claimed fixed but not
  actually fixed, and contradictions. This is not a new open-ended architecture
  review.

## Verdict

**RETURN_FOR_TARGETED_FIXES**

The schema/probe evidence and the rename are clean, and the remediation fixes
most of CR-01..CR-03 and HI-01..HI-08. However, the split-lock API omits the
preflight-rejection outcome required by the frozen 2.0.0 conformance suite, and
the run-version threading leaves real host/provider/execution and stream-frame
paths on legacy constants or unaddressed predicates. The absolute “no tool
event after `run.cancelled`” rule also conflicts with required terminal-run
reconciliation. These are targeted fixes, not a reopening of the design.

## Severity summary

| Severity | Count |
|---|---:|
| Critical | 0 |
| High | 3 |
| Medium | 2 |
| Low | 0 |
| **Total** | **5** |

## Findings

### ACC-01 — HIGH — CR-01/CR-03: split-lock `begin` has no preflight-rejection outcome; unconditional `tool.started` breaks frozen preflight semantics

**Claimed fixed:** CR-01 split-lock transaction; CR-03 frozen 2.0.0 suites
unchanged.

**Evidence:**

- ADR-0006 §4.2 step 1 and Interface §3.1/§3.2 say the runtime calls
  `ToolGateway.begin(input)` under the lock and then appends and fsyncs
  `tool.started`. `ToolBeginResult` only has `{ started, run(signal) }`; there is
  no rejected/pre-start-failure result variant and no normative rule for how a
  `begin` failure maps to a durable event.
- The frozen 2.0.0 suite requires preflight failures to occur **before**
  `tool.started` and to produce a `tool.failed` event with
  `stage: "preflight"` and `sideEffectPossible: false`:
  `packages/conformance/src/scenarios/core.ts:150-175` (STALE_BASE asserts zero
  `tool.started` rows, one `tool.failed` with stage `preflight`) and
  `packages/conformance/src/scenarios/crash.ts:411-417` (stale base must fail
  before `tool.started`). Approval/proposal mismatches are thrown with no tool
  event at all (for example `packages/conformance/src/scenarios/durability.ts`).
- If an implementation follows the described transaction literally, `begin`
  either returns a `started` payload (so runtime appends `tool.started` even for
  STALE_BASE/PATH_ESCAPE/TARGET_NOT_FILE) or throws with no defined
  `tool.failed` row, failing the frozen 2.0.0 suite and changing a 2.0.0
  behavioral guarantee.
- The same gap applies to command pre-spawn cwd failures, whose mapping to
  `tool.failed` with `sideEffectPossible: false` is defined in ADR §4.1 but not
  placed before or after `tool.started` by the transaction.

**Required targeted fix:** add an explicit pre-start rejection outcome to
`ToolBeginResult` (or a normative thrown-error contract) and specify runtime
recording as `tool.failed` from `approved` with the existing error/stage/
sideEffectPossible mapping, with no `tool.started`, preserving frozen 2.0.0
behavior. Update the transaction steps, interface types, and CMD-V14/V16
accordingly.

### ACC-02 — HIGH — CR-02: legacy `CONTRACT_VERSION`/`isToolName` gates remain in real host, provider, and execution paths

**Claimed fixed:** CR-02 run-version threading/API deltas sufficient; 2.1.0
runs offer and execute `command`, while 2.0.0 runs do not.

**Evidence:**

- `packages/runtime-host/src/rpc/sidecar-server.ts:366` rejects `command.tool.propose`
  with the legacy `isToolName` predicate before calling `RuntimeCore.propose`.
  Proposal §2.1 states that legacy `isToolName` stays true only for the three
  legacy tools and that “runtime/proposal code uses the versioned predicate”,
  but the SidecarServer delta only mentions forwarding/validating envelope
  versions and initialize negotiation. Following the written delta leaves
  `command.tool.propose` rejected at the real JSON-RPC boundary for 2.1.0
  clients.
- `packages/runtime-core/src/provider/openai-stream.ts:206` parses provider tool
  calls and rejects any name not accepted by legacy `isToolName`. The design
  requires provider calls to be checked against the run’s allowed set before a
  stream frame is emitted, but omits this parser from the non-frozen
  implementation surface (`runtime-core/src/provider/{tool-result,batch}.ts` is
  listed; `openai-stream.ts` is not). With the written surface, an
  OpenAI-compatible provider cannot return a `command` tool call in a 2.1.0 run,
  and the runtime’s intended allowed-set validation is never reached.
- `packages/execution/src/proposal.ts:54,121,156,175,187` and
  `packages/execution/src/gateway.ts:86` still reject or mis-handle a 2.1.0
  command proposal: `verifyStoredProposal` compares
  `proposal.contractVersion` to the legacy `CONTRACT_VERSION` (`"2.0.0"`),
  rejects `command` via legacy `isToolName`, and its `isMutatingTool` base-hash
  check rejects `command` because `baseContentHash` is intentionally `null`;
  `normalizeArguments` rejects `command`. The proposal adds
  `requiresBaseContentHash` and says ToolGateway uses `ToolScope.contractVersion`,
  but the binding deltas do not state the required run-version-aware
  verification/normalization changes; literal implementation leaves 2.1.0
  command proposals unverifiable/unexecutable.

**Required targeted fix:** update the binding API/change-surface text to require
versioned predicate/run-version use at the sidecar proposal gate, the provider
parser/validator, and the execution verification/normalization path (including
provider files in the non-frozen surface), or define the exact replacement
call flow so no real path rejects `command` in a 2.1.0 run or asks the legacy
constant whether a proposal is valid.

### ACC-03 — HIGH — CR-02: stream frames and command progress have no run-version stamping or publisher API

**Claimed fixed:** CR-02 run-scoped version threading; v2.1 `streamFrame`
schema with `schemaVersion: "2.1.0"` and command `tool.progress` extensions.

**Evidence:**

- `packages/runtime-core/src/runtime-core.ts:1882,1945` construct
  `provider.delta` and `provider.tool_call` stream frames with
  `schemaVersion: CONTRACT_VERSION` (the legacy `"2.0.0"` constant). The
  remediation says run-scoped **events** use the stored run version, but does
  not state that ephemeral stream frames are stamped from the run version, and
  the API deltas do not give `startTurn`/the frame builders a `contractVersion`.
- Draft `docs/contracts/proposals/v2.1/common.schema.json` defines
  `streamFrame.schemaVersion` as `const "2.1.0"`, and the new
  `tool.progress` payload includes `toolCallId`/`channel`/`chunkSeq`. A 2.1.0
  run’s provider frames and progress frames would be emitted as v2.0.0 frames
  (and a command `provider.tool_call` frame would violate the frozen v2 tool
  enum) unless an unstated change fixes it.
- The command progress path has no described producer/consumer wiring:
  `CommandExecutionRequest` (Interface §4) contains an optional `onProgress`
  callback but no `contractVersion`, and `ToolBeginResult.run(signal)` has no
  stream sink or progress callback parameter. `RealToolGateway`/gateway factory
  options have no `StreamHub`/`StreamFrameSink` today, and the design does not
  specify which component wraps `CommandProgressChunk` into a `StreamFrame`,
  nor which version it stamps. CMD-V08 requires progress assertions that the
  described API cannot construct.

**Required targeted fix:** thread the stored run version to every stream-frame
construction path (provider frames and command progress) and define the
command-progress frame publisher/hand-off API (for example a job-scoped stream
sink carrying `contractVersion` on the host side) with v2.1 schema assertions.

### ACC-04 — MEDIUM — CR-01: absolute “no tool event after `run.cancelled`” contradicts terminal-run reconciliation

**Claimed fixed:** CR-01 precedence/no-event rule (TRANS-11) and CMD-V04/V16
assertions.

**Evidence:**

- ADR §4.2 says “no tool event may follow `run.cancelled` (TRANS-11)”, and
  CMD-V04/V16 repeat “no tool event after run.cancelled”/“no event after
  run.cancelled”.
- The same design requires terminal-run unresolved command reconciliation
  (ADR §4.5: “Reconciliation of a terminal run’s command remains available
  while the task has unresolved outcomes”; CMD-V16/Interface §6.1), and in a
  `kill_failed` cancellation path the sequence is `run.cancel_requested` →
  `tool.outcome_unknown(kill_failed)` → `run.cancelled`, with the unresolved
  outcome retained. A later user reconciliation emits `tool.reconciled` after
  `run.cancelled`. The frozen contract already carves this out for task-safety
  reconciliation (`docs/contracts/ERRATA_2_0_1.md` §1, REC-14;
  `packages/conformance/test/contracts.test.ts:148-163`), so the absolute rule
  cannot be implemented as written without forbidding required reconciliation.

**Required targeted fix:** qualify the rule/test assertions so they forbid
run-work `provider.*`/`tool.*` events after a terminal run event while
explicitly permitting the post-terminal task-safety `tool.reconciled` (and
command receipts) exception, and align CMD-V04/V16 expected results.

### ACC-05 — MEDIUM — MD-06/Q12 follow-up: claimed typed rejection/reinitialize of a 2.0.0 subscriber has no implementation path

**Claimed fixed:** MD-06 rejected with reason / Q12 fixed as non-claim: “a
2.0.0 peer receiving a 2.1.0 row rejects `SCHEMA_VERSION_UNSUPPORTED` and may
reinitialize as 2.1.0”, with required typed-rejection/reinitialize tests.

**Evidence:**

- The existing receiving path does not perform version rejection:
  `packages/client-sdk/src/client.ts:780,937-947,989` accepts an event whose
  `schemaVersion` is any string (only a shape guard), and the shell view model
  returns a local `unsupported-version` result
  (`apps/ade/packages/ade-shell/src/common/view-model.ts:302-305`), which the
  shell host turns into connection failure, not a typed
  `SCHEMA_VERSION_UNSUPPORTED` response/reinitialize path
  (`apps/ade/packages/ade-shell/src/node/runtime/host.ts:410-428`).
- The remediation lists client-sdk initialize negotiation but does not specify
  event/stream-frame version validation against the negotiated session version
  or a reinitialize path; the non-claim itself is documented, but the claimed
  typed behavior/test has no defined delta.

**Required targeted fix:** either specify the subscriber-side event/stream
version check and typed reinitialize behavior in the client-sdk/shell API
deltas (with the CMD-V14 test), or narrow the non-claim text to state only that
concurrent mixed-version subscriptions are unsupported and remove the
unimplemented typed-rejection claim.

## Verification performed (passing evidence)

- **Probe re-run:** `node packages/conformance-command-proposal/probe.mjs` on
  the renamed tree: `strictCompile: true` for all five v2.1 + five frozen v2
  schemas under Ajv 8.17.1 (`Ajv2020`, `AllErrors`, `strict: true`), **54
  passed / 0 failed**, index metadata `contractVersion: "2.1.0"`,
  `rpcProtocolVersion: "2.0"`, `canonVersion: "2.0.0"`, 4 tools, 3 mutating
  tools, 31 event types, 7 command types. Draft boundary assertions include
  v2/v2.1 version separation, command proposal/result conditions, runtime-scoped
  rejection, single-line control-character rejection (TAB accepted), mixed
  `canonSnapshot` acceptance, and `compileResult` provenance `2.0.0`.
- **Rename consistency:** no pre-rename identifiers found in ADR-0006,
  CONTRACT_2_1_0_PROPOSAL, COMMAND_TOOL_INTERFACE, COMMAND_OPEN_QUESTIONS,
  `docs/contracts/proposals/v2.1/**`, or the ported probe; `$defs/violetteError`
  and `kind: "violette.tool-proposal"` are consistent, and frozen v2
  identifiers remain renamed-only.
- **Finding dispositions verified fixed:** HI-01 mixed snapshot schema and
  errors `canonRow` union; HI-02 projection inclusion/change surface; HI-03
  command reconciliation no-evidence/no-cleanup rule; HI-04 exit/status mapping
  and UI wording; HI-05 policy/oracle prohibition text; HI-06 single-line
  rejection plus exact Windows `/d /s /c` argv recipe and POSIX argv
  (non-zero exit / quoting fixture tests are specified); HI-07 DoS non-claim and
  risk notice; HI-08 exact draft schema conditions and probes; MD-01..MD-05,
  MD-07 and LO-01/LO-02 text/schema reflections; manager rulings (a)-(d) and
  adjudication follow-ups (fixed shell, precise environment wording without
  secret-free overclaim, binding blob retention/no-GC/disk metric with
  `metrics.ts` counting `blobs/`, timeout wall-clock including kill grace,
  single-line controls, proposal-blob backend/`sessionTaskId` boundary, and
  mixed-subscription non-claim). CR-03 legacy `CONTRACT_VERSION`/`TOOL_NAMES`/
  `TOOL_DEFINITIONS` remain legacy and Compile has its own `2.0.0` packet
  constant decoupled from run/global version.
- **Open questions:** no blocking questions; only deferred future items
  (shell configurability, per-command env/credential injection, timeout
  configurability, blob retention/GC changes, raw-output viewer) are listed as
  deferred, with binding v0.5.0 decisions recorded separately.

## Recommendation

**RETURN_FOR_TARGETED_FIXES**
