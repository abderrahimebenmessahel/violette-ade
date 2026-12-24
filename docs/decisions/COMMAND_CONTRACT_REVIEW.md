# Command Contract Review — Violette ADE 2.1.0 Proposal

- **Review type:** Independent adversarial review. Reviewer did not write the
  design.
- **Review baseline:** branch `docs/agent-command-v0.5.0-design`, commit
  `b7bfb87`; product baseline `walking-skeleton-v0.4.0` (`2916cf6`, product
  `6972680`).
- **Design artifacts reviewed:** [ADR-0006](../adr/ADR-0006-agent-command-execution.md),
  [CONTRACT_2_1_0_PROPOSAL](../contracts/CONTRACT_2_1_0_PROPOSAL.md),
  [COMMAND_TOOL_INTERFACE](../integration/COMMAND_TOOL_INTERFACE.md).
- **Frozen context checked:** `packages/contracts/schemas/v2/**`,
  `packages/contracts/src/{version,tool-types,events,state-machines,envelope}.ts`,
  `packages/runtime-core`, `packages/runtime-host`, `packages/client-sdk`,
  `packages/execution`, `packages/conformance`, `packages/compile`,
  `packages/verification`, and shell `view-model`/approval UI.
- **Executable probes:** [packages/conformance-command-proposal/probe.mjs](../../packages/conformance-command-proposal/probe.mjs)
  (`20` assertions; `18` pass, `2` fail: the line-ending digest claim and
  run-version wiring in `sidecar-server`).

## Verdict

**No — 2.1.0 is not additive-safe as proposed.** The frozen 2.0.0 JSON Schema
set itself is intact, and probe results confirm that unchanged 2.0.0 documents
still validate under `schemas/v2/` while 2.1.0 documents are rejected there as
designed. However, the proposal's compatibility claim is contradicted by
implementation and schema facts already present at `b7bfb87`:

1. Run-scoped versioning is not threaded through the host/runtime APIs, and the
   proposed global `TOOL_DEFINITIONS` change would offer `command` in 2.0.0 runs
   (and can emit a 2.0.0-schema `provider.tool_call` containing `command`).
2. The proposed `CONTRACT_VERSION = "2.1.0"` breaks the frozen 2.0.0 conformance
   and Compile tests, and changes Compile prompt/provenance version despite the
   proposal saying the Compile format stays 2.0.0.
3. Mid-command cancellation cannot meet the proposed ordering under the current
   runtime lock and `ToolGateway.execute` port (no abort signal; `cancel()` waits
   behind `execute()`'s lock while a command runs).
4. Mixed-version Canon snapshots cannot be represented by the proposed v2.1
   `canonSnapshot.rows` schema, which references only the 2.1.0 event schema.

The design can become additive-safe after the required changes in the findings
below, but it must not freeze as written.

## Severity summary

| Severity | Count |
|---|---:|
| Critical | 3 |
| High | 8 |
| Medium | 7 |
| Low | 2 |
| **Total** | **20** |

---

## Critical

### CR-01 — Mid-command cancellation blocks behind the runtime lock; the proposed cancel order is unimplementable with the frozen port

**Violated rules:** ADR-0006 §4.3 cancellation ordering (`run.cancel_requested`
→ kill/reap → terminal tool event → `run.cancelled`), `TRANS-11` (no tool event
after terminal run event), RUN-5, and the user requirement “cancel mid-command”.
Design references: `docs/adr/ADR-0006-agent-command-execution.md:365-387`,
`docs/integration/COMMAND_TOOL_INTERFACE.md:212-260`.

**Evidence:**

- `packages/runtime-core/src/runtime-core.ts:727-808`: `execute()` holds the
  single runtime `withLock` for the entire `tools.execute()` await, including a
  command that may run up to 600 s.
- `packages/runtime-core/src/runtime-core.ts:438-553`: `cancel()` first sets
  `cancellationRequested`, aborts only `active.turn?.controller` (provider
  turn), then awaits `withLock` at line 461 before it can emit
  `run.cancel_requested`; it has no abort handle for a tool.
- `packages/contracts/src/ports/tool-gateway.ts:80`: `ToolGateway.execute` has
  no `AbortSignal` or cancellation handle; it accepts only scope, `toolCallId`,
  and `proposalHash`.
- `packages/runtime-host/src/composition/types.ts:191-217`: `RuntimeCore`
  interface likewise has no tool cancellation input.

**Concrete sequence:** 2.1.0 run starts a command with
`timeoutMs: 600000` (`sleep 60`). User sends `command.run.cancel`. `cancel()`
cannot acquire `withLock` because `execute()` holds it while awaiting the
command. `run.cancel_requested` is therefore not durable until after the
command exits; the executor never sees cancellation, so the command runs to its
normal exit, then `run.cancel_requested` and `run.cancelled` are emitted (or
the timeout path wins). The proposed “`run.cancel_requested` → kill/reap →
`tool.failed(COMMAND_CANCELLED)` → `run.cancelled`” ordering is not achieved.
If an implementer simply emits `tool.failed`/`tool.finished` from the locked
execute path after a racing cancel terminalizes the run, it emits a tool event
after a terminal run event, violating `TRANS-11`.

**Consequence for v0.5.0:** A user “Stop”/cancel cannot stop a running command;
a long command monopolizes all state-changing commands for up to 10 minutes;
the primary safety control is broken. The interface's `AbortSignal` on
`CommandExecutionRequest` has no path from `command.run.cancel`.

**Required change:** Explicitly split the tool execution transaction into:
(a) lock → admit/append `tool.started` and register a per-tool
`AbortController` before releasing the lock; (b) await command execution
outside the lock while a cancellation can acquire the lock, emit
`run.cancel_requested`, abort the controller synchronously, and wait for the
tool's terminal completion; (c) lock → append terminal tool event → append
`run.cancelled`. Add `signal?: AbortSignal` to the host `ToolGateway.execute`
input (additive, host-level) or a host-local cancellation registry keyed by
`(runId, toolCallId)`, and tests for cancel at each phase (approved before
start, executing, after exit before terminal, timeout racing cancel, duplicate
cancel, kill failure). This changes `packages/runtime-core` and host
composition, which the proposal lists as non-frozen but does not specify.

---

### CR-02 — Run-scoped contract version is not carried by any host/runtime API; the literal `TOOL_DEFINITIONS` delta breaks 2.0.0 runs

**Violated rules:** `ENV-2`; compatibility promise (2.0.0 run never emits 2.1.0
rows and never offers `command`); `TOOL-1`; proposal §1.2
(`docs/contracts/CONTRACT_2_1_0_PROPOSAL.md:40-69`) and §2.1
(`:92-99`).

**Evidence:**

- `packages/runtime-host/src/rpc/sidecar-server.ts:345-355` dispatches
  `command.task.start` to `startTask({ objective, message, commandId })` and
  drops `envelope.schemaVersion`; the same is true for all other command
  dispatch branches at `:356-425`.
- `packages/runtime-host/src/rpc/sidecar-server.ts:526-537` `initialize`
  validation accepts only the single global `CONTRACT_VERSION`.
- `packages/runtime-host/src/composition/types.ts:191-217` `RuntimeCore` has no
  `contractVersion`/`schemaVersion` parameter on `startTask`, `propose`,
  `decide`, `execute`, `reconcile`, or `cancel`.
- `packages/runtime-core/src/runtime-core.ts:106-112,2787-2805`: `emit()` uses
  `buildEventDraft` without a run version, so it defaults to the global
  `CONTRACT_VERSION` (frozen `packages/contracts/src/version.ts:15`).
- `packages/runtime-core/src/runtime-core.ts:1532-1535` and `:1811` pass
  `TOOL_DEFINITIONS` directly; `packages/runtime-core/src/runtime-core.ts:1910`
  checks only `isToolName`, and `:1944-1957` stamps `provider.tool_call` with
  the global `CONTRACT_VERSION`.
- `docs/contracts/CONTRACT_2_1_0_PROPOSAL.md:423` proposes adding `command` to
  the global `TOOL_DEFINITIONS` (`packages/contracts/src/tool-types.ts:96-143`).

**Concrete sequence:** A frozen 2.0.0 client initializes (`contractVersion:
"2.0.0"` → server must reply 2.0.0) and starts a 2.0.0 run. Under the literal
proposal, `startTask` receives no version (so a default implementation emits
2.1.0 `run.started`), and `startTurn`/`runAgentLoop` uses the global
four-tool `TOOL_DEFINITIONS` containing `command`. If the provider calls
`command`, `startTurn` accepts `isToolName("command")` and emits a
`schemaVersion: "2.0.0"` `provider.tool_call` frame with
`payload.toolName: "command"`; the frozen v2 schema rejects that frame
(`packages/contracts/schemas/v2/common.schema.json:586-591,634-635` enumerates
only `provider.delta | tool.progress | provider.tool_call` and v2 `toolName` is
`read|write|edit`). Even if the proposal rejects the eventual proposal with
`TOOL_NOT_ALLOWED`, the 2.0.0 stream is already invalid and the 2.0.0 peer has
received a new tool name.

**Consequence for v0.5.0:** The central compatibility mechanism cannot be
implemented from the described interfaces without unspecified API changes; an
implementer following the literal delta causes invalid 2.0.0 frames and breaks
old peers.

**Required change:** Define and thread the run contract version explicitly:
`startTask({..., contractVersion})` (or pass the envelope version from
`SidecarServer`), store it in run state/`run.started`, pass it to every
`emit()`, and validate every command envelope against the addressed run. Add
`toolDefinitionsForRun(contractVersion)` with legacy three-tool list for 2.0.0
and four-tool list for 2.1.0; validate provider tool calls against the run's
allowed set before emitting `provider.tool_call`. Add CMD-V14 tests for a
2.0.0 run in the same sidecar after a 2.1.0 run and for a provider that
requests `command` in a 2.0.0 run.

---

### CR-03 — The frozen 2.0.0 conformance/Compile tests cannot pass unchanged; the global `CONTRACT_VERSION` bump contradicts the Compile compatibility claim

**Violated rules:** Compatibility statement (`docs/adr/ADR-0006...:560-573`),
`docs/contracts/CONTRACT_2_1_0_PROPOSAL.md:511-535`, proposed frozen-file plan
`:422` and `:468-472`.

**Evidence:**

- `docs/contracts/CONTRACT_2_1_0_PROPOSAL.md:422` sets
  `CONTRACT_VERSION = "2.1.0"`.
- Frozen conformance test `packages/conformance/test/schemas.test.ts:311-316`
  asserts `CONTRACT_VERSION === "2.0.0"`; every sample event at `:72-88` uses
  `schemaVersion: CONTRACT_VERSION` and validates against `schemas/v2/`; the
  manifest parity test at `:561-571` compares `manifest.contractVersion` to
  `CONTRACT_VERSION` and `manifest.toolNames` to `TOOL_NAMES`.
- Frozen `packages/conformance/test/security.test.ts:87-88` asserts
  `TOOL_NAMES` sorted is exactly `["edit", "read", "write"]` and `bash` is
  absent.
- Frozen reference system builds `ProposalCore.contractVersion:
  CONTRACT_VERSION` (`packages/conformance/src/reference/system.ts:557-568`)
  and runtime events use `CONTRACT_VERSION` (`:316-327`, `:1072`, `:1103`).
- Frozen reference compiler and production compiler use the same global for
  the packet header and provenance:
  `packages/conformance/src/reference/compiler.ts:57-59,241-243`;
  `packages/compile/src/compiler.ts:85-87,274-276`; frozen
  `packages/compile/test/compile-provenance.test.ts:50-57` expects
  `[violette compile-packet v2.0.0]`. The proposal says Compile provenance stays
  `"2.0.0"` (`CONTRACT_2_1_0_PROPOSAL.md:308-311`).
- The proposal adds scenarios to `packages/conformance/src/scenarios/index.ts`
  (`:457-458`), while `packages/verification/src/conformance.ts:49-65`
  hard-fails unless `scenarios.length === 46`.

**Probe result:** `packages/conformance-command-proposal/probe.mjs` confirms
the two frozen assertions exist; if the proposal's constants are applied,
`CONTRACT_VERSION` is no longer `2.0.0` and `TOOL_NAMES` is no longer the exact
3-tool list. This is not an unchanged frozen suite; the proposal itself lists
edits to those tests.

**Concrete failure:** A frozen 2.0.0 conformance package (the suite the review
angle requires to pass unchanged) imports the workspace contracts package and
immediately fails the version and tool-catalog tests, then builds 2.1.0-schema
samples that fail v2 schema validation. Separately, any 2.0.0 Compile request
under a 2.1.0 global gets header `v2.1.0` and provenance `2.1.0`, while the
proposed v2.1 ports schema still constrains `compileResult.provenance.
contractVersion` to `"2.0.0"` (`packages/contracts/schemas/v2/ports.schema.json`
is frozen at 2.0.0; the proposal line 310 says it remains 2.0.0).

**Consequence for v0.5.0:** The claim “Contract 2.0.0 behavior, schemas, and
clients remain valid” is false at the source/test suite level, and the
“frozen 46-scenario suite unchanged” requirement cannot be met by editing the
same suite.

**Required change:** Keep `CONTRACT_VERSION = "2.0.0"` as the legacy constant
used by existing 2.0.0 code and tests; introduce separate
`CONTRACT_VERSION_2_1_0 = "2.1.0"`/`LATEST_CONTRACT_VERSION` and explicit
version parameters. Keep Compile's packet-format version at `2.0.0` independent
of run contract version (or explicitly version it in both v2.1 schema and
compiler with separate tests). Add a new compatibility suite/package that runs
the frozen 2.0.0 tests against a 2.1.0 runtime without changing their
assertions, and update the scenario-count gate in `verification` only for the
new suite.

---

## High

### HI-01 — Mixed-version Canon replay gives v2.1 `canonSnapshot.rows` a single-version schema; a 2.0.0→2.1.0 branch cannot be a valid v2.1 Compile request

**Violated rule:** Proposal §1.2 mixed branches
(`docs/contracts/CONTRACT_2_1_0_PROPOSAL.md:67-69`), Compile port shape
unchanged (`:308-311`), schema dispatch (`:31-38`).

**Evidence:** v2 `canonSnapshot.rows` is an array whose `items` reference one
schema: `packages/contracts/schemas/v2/ports.schema.json:592-610`. The proposal
says v2.1 `canonSnapshot.rows` references the v2.1 event schema (`:311`), and
v2.1 `event.schema.json` has `schemaVersion: const "2.1.0"` (`:273`). A branch
that starts with a 2.0.0 run and later has a 2.1.0 run contains both 2.0.0 and
2.1.0 event rows; the v2.1 schema rejects the 2.0.0 rows, and the v2 schema
rejects the 2.1.0 rows. No schema accepts the mixed snapshot. Compile's
`compileRequest.canon` is required for every compile
(`packages/contracts/src/ports/compile.ts:55-59`).

**Consequence:** Compile on a task after its first 2.1.0 run fails schema
validation or forces the runtime to bypass the port schema; task history from
before the upgrade cannot be compiled. The proposal's own compatibility
sequence (2.0.0 run then 2.1.0 run) creates this state.

**Required change:** Define v2.1 `canonSnapshot.rows` as a version-dispatched
union (v2.0.0 event schema or v2.1.0 event schema) or record snapshot schema
version and supply a mixed-schema `oneOf`; add a probe for a two-row branch
(one 2.0.0, one 2.1.0) and a Compile test over it. Keep `compileResult`
provenance version separately defined.

### HI-02 — Provider projection irreversibly drops command exit metadata and output; the needed file is omitted from the implementation surface

**Violated rule:** ADR §4.4 output/projection (`docs/adr/ADR-0006...:389-418`),
interface §3.1 result projection (`docs/integration/COMMAND_TOOL_INTERFACE.md:287-293`),
AGENT-5.

**Evidence:** `packages/runtime-core/src/provider/tool-result.ts:99-144`
serializes only `{toolCallId, toolName, targetPath, status, postContentHash,
error}` for every non-`read` tool; it never reads a `tool.finished` command
summary, stdout/stderr blobs, exit code, timeout, or termination like
`read`. `CommandResultSummary` is attached to `tool.finished`/`tool.failed`
(`CONTRACT_2_1_0_PROPOSAL.md:258-264`), but `buildToolResultProjection` is not
mentioned in the proposal's non-frozen implementation list
(`CONTRACT_2_1_0_PROPOSAL.md:489-498`).

**Consequence:** The model would receive only a metadata JSON with `status:
"succeeded"`/`"failed"` and no exit code or bounded stdout/stderr excerpt.
CMD-V01/V03/V08 expected “projection bounded/redacted” and “command output”
would pass only if tests assert a narrow field; the actual agent would not see
the command outcome. The redaction table in this file also differs from the
proposal's shared table (`:18-31` vs ADR `485-493`).

**Required change:** Add `provider/tool-result.ts` to the implementation scope;
branch on `toolName === "command"` to read the terminal event summary and load
both blob prefixes from the task-local blob store, compose deterministic
metadata + decoded output, redact with the shared table, cap at 4 KiB, and
record original/projection hashes. Add CMD-V01/V03/V08/V09 assertions on
projection content, not only metadata.

### HI-03 — Command reconciliation reuses file-mutation evidence/cleanup paths on the cwd; a nested `cwd` can target an unrelated temp-name file in the worktree root

**Violated rule:** Command reconciliation no-file-evidence rule
(`ADR-0006:429-438`), task/worktree file safety (`ADR-0004`), `SEC-5` path
boundary.

**Evidence:**

- `packages/skeleton-composition/src/gateway.ts:443-487` `reconcile()` loads
  `started.targetPath`, constructs a `RecoverableMutation`, calls
  `collectReconciliationEvidence()`, then unconditionally calls
  `cleanupTempForNotApplied(this.mutator, targetPath, ...)`.
- `packages/execution/src/reconciliation.ts:33-49` calls
  `mutator.hashExisting(targetPath)` (for `cwd` this hashes a directory, which
  returns `null` after catching a file-read failure, but still invokes
  file-evidence logic).
- `packages/execution/src/mutator.ts:440-467` `tempCandidatePaths()` resolves
  `path` using `resolveForEvidence` and takes `dirname(target)`; for a nested
  `cwd` such as `"src"` the resolved target is `<worktree>/src`, so `dirname`
  is the **worktree root**, and cleanup removes
  `<worktree>/.violette-tmp-<toolCallId>`. For `cwd: "."`, `normalizeProjectPath`
  rejects `"."` before resolution, so cleanup is skipped (inconsistent
  behavior).

**Concrete sequence:** 2.1.0 run command with `cwd: "src"` crashes after
`tool.started`; user chooses `resolution: "not_applied"`; the reconcile handler
calls `cleanupTempForNotApplied` with `targetPath: "src"` and attempts removal
of `<worktree>/.violette-tmp-<toolCallId>`. A pre-existing file with that
generated name in the worktree root (for example a temp file left by a file
tool or a user file) is deleted even though the command never created a temp
file.

**Consequence:** Command reconciliation invokes a file-mutation cleanup that is
not applicable and can delete an unrelated file in the worktree; the root-cwd
case silently skips the same logic, so behavior is path-dependent and cannot
be defined as safe.

**Required change:** In the command branch, do not call
`collectReconciliationEvidence`, `tempPresent`, or `cleanupTempForNotApplied`;
construct null `ReconciliationEvidence` directly. Add tests for both `cwd:
"."` and nested `cwd` with a sentinel `.violette-tmp-<toolCallId>` in the
worktree root proving it is untouched.

### HI-04 — Existing gateway/UI/status mapping misreports command outcomes: `sideEffectPossible` is hard-coded false, command summary is dropped, and non-zero exit becomes `succeeded`

**Violated rules:** `TEX-4`/structured results, ADR §4.3 outcomes
(`docs/adr/ADR-0006...:357-383`), UI honesty (`:512-524`), projection status.

**Evidence:**

- `packages/skeleton-composition/src/gateway.ts:376-401` emits every
  `outcome.status === "failed"` as `tool.failed` with
  `sideEffectPossible: false`, ignores `outcome.sideEffectPossible`, and does
  not attach `command`. The design requires timeout/cancel failures to carry
  `sideEffectPossible: true` and `command` metadata
  (`COMMAND_TOOL_INTERFACE.md:278-285`).
- `packages/contracts/src/ports/tool-gateway.ts:27-39` defines only
  `succeeded | failed | cancelled | outcome_unknown`; the design maps a normal
  non-zero exit to `tool.finished`/succeeded (`ADR-0006:357-360`,
  `COMMAND_TOOL_INTERFACE.md:280`). Existing `view-model.ts:664-671` sets
  `phase = "succeeded"` on `tool.finished`, and `browser/widget.tsx:269` labels
  every non-read succeeded tool “committed in the running system”.
- `packages/runtime-core/src/provider/tool-result.ts:142-143` then emits
  `status: "succeeded"` for that non-zero exit.

**Consequence:** User, model, and automation see `succeeded`/“committed in the
running system” for `exit 1`; timeout/cancel `tool.failed` reports
`sideEffectPossible: false` unless all gateways are updated; tests that inspect
only `tool.finished` exit code could pass while existing surfaces violate the
design's UI rules.

**Required change:** Update `RealToolGateway` to propagate
`sideEffectPossible`, `stage`, error, and `command` summary. Define a clear
status projection for command (either add `command.exitCode`/`termination` to
UI/automation status derivation so `succeeded` is never displayed as success
on non-zero exit, or use a typed failed outcome for non-zero exit). Add
assertions for `exit 1`, timeout, cancellation, and blob-persistence failure in
events, view model, automation, and provider projection.

### HI-05 — The host approval oracle can auto-approve a command; “explicit user approval” is only a product-driver convention

**Violated rule:** `TOOL-9`, `mutations_only`, ADR §3
(`docs/adr/ADR-0006...:229-256`), requirement “every command requires explicit
user approval”.

**Evidence:** `packages/runtime-core/src/runtime-core.ts:1367-1417` calls
`options.approve` for any proposal returning `awaiting_approval`; if the host
oracle returns true it calls `this.decide(... decision: "approve", approvalId:
this.newId())`, producing `tool.approved` with `approvedBy: "user"`. The
oracle input carries only `toolCallId`, `toolName`, `proposalHash`,
`targetPath` (`packages/contracts/src/agent.ts:58-64`), not the exact command.
ADR line 255-256 says the product driver “never supplies an auto-approval
oracle for `command`”, but the runtime/contract does not enforce that, and
`runAgentLoop` is a public API.

**Concrete sequence:** A host calls `runAgentLoop(provider, { approve: () =>
true })` or injects any oracle; the provider emits a `command` proposal; the
loop calls the oracle, then `decide(approve)` and emits `tool.approved` as
`approvedBy: "user"` without the exact-command approval card. This directly
contradicts the approval security control.

**Required change:** Make `command` approval path non-overridable in the
runtime: never call `AgentLoopOptions.approve` for `command`, or change the
oracle signature/enforcement so command requires a durable UI decision bound to
the exact proposal; reject auto-approval attempts with `TOOL_NOT_APPROVED` and
add a negative test. Update `ToolApprovalOracle` docs/types accordingly.

### HI-06 — Windows invocation and approval-card equivalence are under-specified; exact display does not guarantee the exact command line executed

**Violated rule:** Approval card “exact command string” (`ADR-0006:142-160`,
`COMMAND_TOOL_INTERFACE.md:381-394,456-467`), shell semantics
(`ADR-0006:264-281`), `TEX-13`.

**Evidence:** The design fixes `cmd.exe /d /s /c` and says the string is passed
as the single `/c` operand “without rewriting” (`ADR-0006:271-274`), but does
not specify how Node builds the Windows command line (whether
`windowsVerbatimArguments`, quoting, array vs string), nor how `/s`'s outer
quote-stripping interacts with a command whose first/last characters are
quotes. `CommandToolArguments` permits newlines and arbitrary UTF-8 control
characters except NUL (`CONTRACT_2_1_0_PROPOSAL.md:128-129`); the approval card
renders raw text (`COMMAND_TOOL_INTERFACE.md:456-459`), so bidi controls,
CR/LF, or shell metacharacters can make the visible card misleading or split
the “single” command into multiple shell lines. The test plan has no quoting/
control-character fixture; `CMD-V01` uses a simple command.

**Consequence:** The card may show a string that the OS/shell executes
differently than the user reads; a malicious/accidental quote or newline could
change command semantics; “verbatim display” is not a verified execution
contract.

**Required change:** Specify the exact Windows command-line construction
(include a tested recipe for `cmd.exe /d /s /c` and argument quoting; avoid
Node `shell:true`). Add golden tests for quotes, `&|<>^%`, `%VAR%`, `!`, CRLF,
newlines, Unicode/bidi controls, and trailing/leading spaces; decide whether to
reject or visibly escape control/bidi characters in the card while showing the
exact bytes. Do not call the command “exact as executed” until this is verified.

### HI-07 — No resource-exhaustion limits or explicit DoS non-claim

**Violated rule:** Security posture/non-claims (`ADR-0006:460-505,615-638`),
verification plan.

**Evidence:** The design caps stored output (1 MiB/stream), streaming (64 KiB),
projection (4 KiB), and wall-clock timeout (1 s–600 s) (`ADR-0006:338-355,
395-401`), but places no limit on CPU, memory, disk writes, number of
processes/threads, file descriptors, network use, or command-created files.
The non-claims list (`ADR-0006:615-638`) does not mention fork bombs, disk
exhaustion, memory exhaustion, or CPU starvation. A command can fork-bomb or
allocate memory/disk until the user kills it; timeout termination may itself be
unable to run under resource exhaustion, and the worktree/disk is not bounded.

**Concrete sequence:** Approved `node -e` or shell loop allocates all memory or
spawns children in a loop; timeout kills the tree only after the host/OS is
already starved; no memory/disk quota protects the app or user machine.

**Consequence:** An approved command can DoS the developer machine; the design
should explicitly accept this residual risk or add bounded resource controls.
At minimum, add these non-claims to the ADR/UI risk notice and test that output
flood does not exhaust runtime memory/disk (the current output cap only covers
stored prefix, not child resource use).

### HI-08 — The proposed v2.1 schema delta is not exact/consistent enough to freeze

**Violated rules:** Proposal §1.1 “No schema is loosened to accept both”
(`CONTRACT_2_1_0_PROPOSAL.md:31-38`), §2.2/§4 schema deltas (`:113-149,
256-313`), exact frozen-file plan (`:418-446`).

**Evidence/findings:**

- The proposal line 273 says `event.schema.json` “event envelope
  `schemaVersion` is `const "2.1.0"`”, but the relevant `const` is in
  `packages/contracts/schemas/v2/common.schema.json:346-348` (commandEnvelope)
  and `:435-437` (eventEnvelope). The `common.schema.json` delta list
  (`:430`) only says “Expanded tool/error/argument/stream definitions”; an
  implementer can copy v2 common without changing the envelope consts and then
  reject every 2.1.0 event/command.
- The proposal line 302-306 changes v2.1 `proposalCore`/`storedProposal`
  `contractVersion` to an enum `["2.0.0","2.1.0"]` while line 37 says “No
  schema is loosened to accept both”; a v2.1 proposal blob with
  `contractVersion: "2.0.0"` and a 2.1.0 envelope is not rejected by the stated
  schema condition (only `toolName: "command"` is forced to 2.1.0).
- `ToolFinishedPayload.command` is described as “required-for-command” (`:259`)
  but no `allOf`/`if-then` schema condition is provided; as written the v2.1
  schema likely allows a `toolName: "command"` finished event without `command`
  or with the old `verification` values. Similar optional `command` on
  `ToolFailedPayload` is not constrained to command outcomes.
- `RuntimeStartedPayload.contractVersion` remains const `"2.0.0"` on a v2.1
  event schema whose envelope is 2.1.0 (`:273-275`); the schema does not
  reject a 2.1.0-schema `runtime.started` event (which the design says must
  stay 2.0.0-schema), leaving the compatibility rule runtime-only.
- `TOOL_DEFINITIONS` snippet uses `"parameters": { "$ref":
  "commandToolArguments" }` (`:140-149`); provider requests receive the
  definition but not the `$defs` container, so the `$ref` is unresolved unless
  explicitly inlined. The prose says “without `$ref` preserved” but the schema
  delta doesn't define the inline shape.

**Consequence:** A codegen/validator implementation can produce v2.1 schemas
that reject valid 2.1.0 documents or accept invalid command/tool events; the
frozen contract would be internally inconsistent. Add exact v2.1 JSON Schema
conditionals and a probe against the actual v2.1 files before freeze.

---

## Medium

### MD-01 — Schema freeze digest is line-ending-sensitive; the proposal's `a8da…` assertion and the Windows baseline disagree

**Violated rule:** Proposal §1.1/§8 (`CONTRACT_2_1_0_PROPOSAL.md:27,508-514`),
reproducible wire-neutrality update.

**Evidence/probe:** `schemas/v2/index.json` LF-normalized/git-blob SHA-256 is
`a8da6464…8cf5c` (matches `CONTRACTS_FREEZE_V2.md:47`), but the
`core.autocrlf=true` working tree hashes to `57265d42…e12f`;
`tests/fixtures/wire-neutrality-baseline.json:368` records the CRLF digest
`57265d…`; `packages/verification/src/wire-neutrality.ts:76-80,146-147` hashes
raw `readFileSync` bytes. Probe assertion 18 fails (see probe output).

**Consequence:** The proposal tells implementations to assert the LF digest
while the repository's Windows CI/baseline uses raw working-tree bytes; the
assertion or the wire-neutrality gate fails depending on checkout line endings.
The 2.1.0 baseline update procedure needs a canonical LF/byte-normalization
rule or a cross-platform stable hash.

**Required change:** Normalize hashing for schema freeze assertions (hash canonical
LF bytes or `git cat-file` blob) or configure `.gitattributes`/fixture
serialization; record that policy in the baseline update. Do not claim a single
digest across CRLF/LF checkouts without normalization.

### MD-02 — `CommandProposalReader` trusts a caller-supplied `taskId`; raw command secrets have no enforced task/session authorization boundary

**Violated rule:** Task isolation (`ADR-0004`), command secret handling
(`ADR-0006:478-500`), interface §4 (`COMMAND_TOOL_INTERFACE.md:325-364`).

**Evidence:** `CommandProposalReader.readCommandProposal` takes `taskId`,
`toolCallId`, `proposalRef`, `expectedProposalHash` from its caller and returns
the exact command (`COMMAND_TOOL_INTERFACE.md:343-357`). The design says
“host-local read of the task's own proposal blob... Never searches another
task's storage”, but the signature has no authenticated session/selected-task
parameter or capability; it relies on the bridge to pass the allowed task.
Existing shell review code scopes by `taskId`/selection, but that is a UI
convention, not this port's contract. Proposal blobs contain the exact command
(which may contain secrets) in plaintext (`ADR-0006:481-484`).

**Consequence:** If the renderer bridge naively forwards a taskId from a
different task/window, an approval UI could read another task's command text;
the proposal has no test for cross-task proposal reads. The raw command is
also exposed to any renderer compromise by design.

**Required change:** Make the reader derive/verify the task from the trusted
session/backend selection, require `proposalRef` hex validation, and add a
negative test that task B's proposal cannot be read from task A's selected
session. Document that local UI/automation has plaintext command access and
keep automation/notification responses free of it.

### MD-03 — Crash after `command.received` for a 2.1.0 task start has no `run.started`; “derive run version from run.started” has no fallback

**Violated rule:** Proposal §1.2 (`CONTRACT_2_1_0_PROPOSAL.md:51-56`),
recovery/ledger semantics (`TRANS-9`), crash table.

**Evidence:** `packages/runtime-core/src/runtime-core.ts:382-418` emits
`run.started` inside the task-start handler, while `executeCommand` emits
`command.received` before invoking the handler (`:2673-2683`). If the process
dies between those rows, replay has a durable 2.1.0 `command.received` row with
`runId: null` and no `run.started`. Recovery's step 2 completes the in-progress
ledger command (`:2324-2340`) and emits `command.completed` with
`runId: activeRunIdOrNull()`, but the proposal does not say which schema
version that recovery row must use; the run version cannot be read from a
nonexistent `run.started`.

**Consequence:** A 2.0.0 task-start crash could produce a 2.1.0 recovery row (or
vice versa), breaking a 2.0.0 subscriber; an implementer may fall back to the
global constant, reintroducing CR-02.

**Required change:** Define the durable version source for orphan
`command.received` rows (use the receipt row's envelope `schemaVersion`, or
persist the run version in the receipt payload additively), and specify
recovery emission/stamping for `command.completed` and any run-start repair.
Add crash-after-receipt tests for both 2.0.0 and 2.1.0 task starts.

### MD-04 — `client-sdk` and per-session `initialize` negotiation are omitted from the change surface; multiple logical sessions can disagree

**Violated rule:** Proposal §1.3 (`CONTRACT_2_1_0_PROPOSAL.md:71-81`), §7
non-frozen implementation surface (`:489-498`).

**Evidence:** `packages/client-sdk/src/client.ts:233-246` sends the global
`CONTRACT_VERSION` and rejects any response not exactly equal to it;
`packages/runtime-host/src/rpc/sidecar-server.ts:252` returns the global
`CONTRACT_VERSION` on `initialize`, and `:526-537` accepts only that value.
`SidecarServer` supports multiple logical sessions on one pipe (RPC-8), but
there is no per-session negotiated version state described. The proposal's
non-frozen list mentions runtime-host composition/rpc but not `client-sdk`.

**Consequence:** A 2.1.0 shell client cannot connect to a 2.1.0 sidecar unless
it assumes `CONTRACT_VERSION` is 2.1.0 and checks exact equality; a 2.0.0
client requires the server to return 2.0.0; if one session negotiates 2.1.0
and another 2.0.0, the server needs per-session behavior. Without these
changes, compatibility claim CMD-V14 is not implementable.

**Required change:** Update `client-sdk` to accept the negotiated version
(and request the latest supported version or an explicit one); track the
negotiated version per session in `SidecarServer` and return it on
`initialize`/`ping` as appropriate; document 2.0.0/2.1.0 session coexistence.
Add tests with two logical sessions and a 2.0.0 client.

### MD-05 — Command failure semantics for timeout/cancel/blob-persistence loss are ambiguous and leave run/blocking behavior under-specified

**Violated rule:** `REC-1`/`TOOL-8`, ADR §4.3/§4.4 (`ADR-0006:357-383,
403-409`), interface terminal mapping (`COMMAND_TOOL_INTERFACE.md:276-285`).

**Evidence:** The design emits `tool.failed` for `COMMAND_TIMEOUT` and
`COMMAND_CANCELLED` with `sideEffectPossible: true` (`ADR-0006:361-367`), but
`tool.failed` is terminal and does not create a task-scoped unresolved outcome
in `RuntimeCore`/`RuntimeProjection` (only `tool.outcome_unknown` does; see
`packages/runtime-core/src/state/projection.ts:346-350`). The run continues
after a timeout (single-call failed projection) or fails the batch. For blob
persistence failure, the design emits `tool.failed(INTERNAL_ERROR, command:
null, sideEffectPossible: true)` (`ADR-0006:406-409`); the process did run but
exit code/output is lost, yet the tool is terminal failed rather than unknown,
and the model can emit another command proposal. The contract must decide
whether these are known failed outcomes (no unresolved) or unresolved; the
current text mixes “sideEffectPossible: true” with “no block”.

**Consequence:** Users/model can continue mutating after a command that may
have partially executed/exited non-zero; or implementations may route these
through `outcome_unknown` and block, producing divergent behavior across
conforming implementations. Tests could pass one path while violating the
other.

**Required change:** State explicitly: timeout/cancel after reaping is a
terminal failed outcome (not unresolved) and why; blob-persistence failure
should either preserve the known exit/termination summary in a new
`unavailable` stream form or become `tool.outcome_unknown` because the result
is not trustworthy. Add tests for run completion/blocking after each.

### MD-06 — Mixed-version peers attached to one task/sidecar have no isolation path; a 2.0.0 subscriber breaks as soon as a 2.1.0 run starts

**Violated rule:** Compatibility promise (`CONTRACT_2_1_0_PROPOSAL.md:77-81,
548-550`), multi-session RPC (`RPC-8`).

**Evidence:** The proposal says a 2.0.0 peer that receives a 2.1.0 row rejects
it and is “outside the ... promise” (`:79-81`), but `SidecarServer` serves one
task branch to all subscribers; there is no per-session event filtering or
separate Canon branch. Once a 2.1.0 client starts a 2.1.0 run on a task currently
observed by a 2.0.0 client, the next published row is 2.1.0 and the 2.0.0
client fails; the only 2.0.0-safe state is “all peers on this task use 2.0.0
runs.” The 2.1.0 run's `run.started` is 2.1.0, not a command row, so even a
run that never calls `command` breaks the old subscriber.

**Consequence:** Multi-window/clients mixing app versions on one task will
lose the old client; the compatibility promise is narrower than “a 2.0.0 peer
that never receives the new tool”. Need explicit product/API rule and test.

**Required change:** Either forbid mixed-version sessions on one task/branch,
add a handshake that refuses 2.0.0 subscription to a branch containing 2.1.0
rows with a clear typed error, or define a session-version filter (likely
conflicting with contiguous seq/replay contracts). Document and test the
chosen boundary; update ADR compatibility statement.

### MD-07 — The 15-case verification plan misses critical sequences and has assertions that can pass while the invariant is violated

**Violated rule:** Verification plan completeness (`ADR-0006:536-558`),
backward-compatibility evidence (`:560-573`).

**Evidence/gaps against the proposed plan:**

- **Cancellation:** CMD-V04 covers cancel during execution, but not cancel
  between approval and `tool.started`, cancel after exit but before
  `tool.finished`, timeout racing cancel, duplicate/new-commandId cancel, kill
  failure during cancel (the `cancelling` branch of RUN-15), or a 2.0.0 run's
  cancel path. These are the exact races where CR-01/HI-04 fail.
- **Crash:** CMD-V06/V07 cover crash after start/exit before terminal, but not
  crash after `tool.finished` before `tool.result_projected`, nor crash in a
  `cancelling` run, nor crash after `tool.started` before spawn (the design
  treats it as unknown; needs an explicit test to prevent accidental `aborted`).
- **Output/durability:** CMD-V08 only checks sizes/hashes; it can pass while the
  child blocks on a full pipe (if the implementation stops draining) or while
  blob persistence failure is mishandled. No case injects blob-store failure,
  empty streams, CRLF, invalid UTF-8, or a child that writes a secret in a
  discarded suffix/progress frame boundary.
- **Status:** CMD-V01 only exercises exit 0; no test covers non-zero exit
  rendering in `tool.finished`/view model/projection/automation (HI-04).
- **Batch/approval:** CMD-V11 denies the first call, but does not test first
  command timeout/cancel followed by a second call, two approvals racing, or a
  command mixed with `read`/`write` in one batch.
- **Compatibility:** CMD-V14 is described in one row; it does not require
  running the *frozen* 2.0.0 conformance suite unchanged (CR-03), a 2.0.0 and a
  2.1.0 client attached to the same sidecar/task (MD-06), the 2.0.0 run
  provider-tool-call `command` negative (CR-02), or the actual v2.1 schema
  probes (HI-08).
- **Security:** CMD-V12 checks static cwd escapes but not a symlink/junction
  swapped between approval and spawn; CMD-V09 checks known secret shapes but not
  raw command text in the proposal blob, approval bridge, logs, or Automation
  responses; no fork-bomb/disk/memory/background-process test or explicit
  non-claim assertion (HI-07).
- **UI approval equivalence:** CMD-V13 tests a simple `node -e` command and a
  card screenshot/text; it does not cover quotes, `&|<>^%`, newlines, CRLF,
  bidi/control characters, or any difference between displayed text and actual
  shell input (HI-06).

**Consequence:** The suite can pass while CR-01/HI-02/HI-04/HI-06/MD-05 are
broken, and it does not prove the backward-compatibility claim required by the
milestone.

**Required change:** Add explicit cases for the listed races, nonzero exit, blob
persistence failure, pipe backpressure/drain, comment/control quoting,
frozen-suite compatibility, mixed-version clients, and v2.1 schema negatives;
include invariant-level assertions (event order, schema validation, raw-secret
absence, process absence), not only high-level outcome shapes.

---

## Low

### LO-01 — `TOOL_DEFINITIONS` uses an unresolved `$ref` and mixes code-point vs UTF-8 byte limits

**Evidence:** `CONTRACT_2_1_0_PROPOSAL.md:138-149` shows `parameters: { "$ref":
"commandToolArguments" }` while `TOOL_DEFINITIONS` is sent directly in
provider requests (`packages/contracts/src/tool-types.ts:89-94`,
`packages/runtime-core/src/runtime-core.ts:1811`); provider requests have no
`$defs` container. Line 120 uses JSON Schema `maxLength: 8192` (code points)
while line 128 says runtime enforces 8,192 UTF-8 bytes; a 8,192-character
multi-byte string passes the schema but fails runtime.

**Consequence:** Providers may receive an unresolvable schema; validation error
behavior differs by implementation. Fix by inlining the argument schema in
`TOOL_DEFINITIONS` and documenting schema length as an upper bound with the
byte check as authoritative.

### LO-02 — Schema does not enforce the runtime-scoped 2.0.0 rule; timeout/cancel race is not specified

**Evidence:** `CONTRACT_2_1_0_PROPOSAL.md:60-64,273-275` says runtime-scoped
events remain 2.0.0 and `RuntimeStartedPayload.contractVersion` stays 2.0.0;
the v2.1 schema is not shown with a rule rejecting a 2.1.0-schema
`runtime.started` (and the probe confirms the v2 schema's const value at
`packages/contracts/schemas/v2/event.schema.json:662-677`). Separately, the
design specifies normal exit vs cancel but not the timeout-vs-cancel race
(`ADR-0006:357-383`); an implementation may emit `COMMAND_TIMEOUT` and then
`COMMAND_CANCELLED` or two terminal events. Add explicit precedence (first
durable terminal outcome wins; cancellation still terminalizes the run) and a
race test.

---

## Frozen-file changes verified as required

The following are confirmed as required or missing from the proposal's §7 list:

**Confirmed required frozen changes in the proposal:**

- `packages/contracts/src/version.ts`, `tool-types.ts`, `paths.ts`, `events.ts`,
  `errors.ts`, `ports/tool-gateway.ts`, `index.ts` (comment).
- New `packages/contracts/schemas/v2.1/{index,common,command,event,errors,ports}.schema.json`
  (but see HI-08: the delta must specify common envelope consts and
  conditionals).
- `packages/contracts/{package.json,package-lock.json,README.md}`.
- `packages/conformance/**` listed in proposal §7, including
  `src/reference/{system,target,redaction}.ts`, new `command-executor.ts` and
  `scenarios/command.ts`, `scenarios/index.ts`, `security/guard.ts`, tests,
  README/package metadata. The proposal's list omits
  `src/reference/compiler.ts` (uses `CONTRACT_VERSION` and would fail Compile
  prompt/provenance tests under CR-03) and the `packages/conformance` scenario
  count consumers in `packages/verification/src/conformance.ts:49-65` (not
  frozen, but must change for new scenarios).
- `docs/contracts/{CONTRACTS,TRACEABILITY,IMPLEMENTATION_GUIDE}.md` and this
  proposal file.

**Verified required but missing from the proposal's implementation surface
(not frozen by MT-17):**

- `packages/compile/src/compiler.ts` (global `CONTRACT_VERSION` in packet header
  and provenance) and `packages/compile/test/compile-provenance.test.ts`.
- `packages/client-sdk/src/client.ts` (`initialize` exact-version check and
  version default).
- `packages/runtime-core/src/provider/tool-result.ts` (command projection) and
  `packages/runtime-core/src/provider/batch.ts` (if `mutationTargetKey` treats
  command as mutating).
- `packages/runtime-core/src/state/projection.ts` (unresolved/command
  reconciliation shapes).
- `packages/skeleton-composition/src/gateway.ts` (failed mapping/command
  summary/reconcile cleanup).
- `packages/execution/src/{reconciliation,mutator,proposal,gateway}.ts`
  (skip file evidence/cleanup for command; argument normalization).
- `packages/verification/src/{conformance,wire-neutrality}.ts` (scenario count,
  line-ending digest policy).
- Shell UI (`apps/ade/packages/ade-shell/src/common/view-model.ts`,
  `browser/task-widgets.tsx`, `node/review-service.ts`) for command approval
  card/transcript and non-zero-exit status; `packages/automation-api` projection
  checks for new event fields.

**Frozen files that should remain unchanged and appear correct:** 
`packages/contracts/schemas/v2/**` (probe confirms v2 semantics for 2.0.0
documents and rejection of 2.1.0), `packages/contracts/src/{commands,
state-machines,envelope,canon-row,canon-frame}.ts`, `packages/conformance-
adversarial/**`, and `docs/contracts/{ERRATA_2_0_1,V2_SKELETON_LIMITATIONS}.md`.

---

## What could not be verified

- **No actual v2.1 schema files exist at `b7bfb87`.** `schemas/v2.1/` was not
  created, so the actual v2.1 cross-file `$ref` resolution, `if/then`
  conditionals, `oneOf` behavior, and schema-set dispatch could not be run.
  Probe assertions stop at the frozen v2 schema and the proposal text.
- **No command executor or host implementation exists.** Cancellation, kill
  tree, Windows Job Object, POSIX process-group behavior, output capture, blob
  fsync ordering, and UI approval loading could only be reviewed statically
  against existing 2.0.0 code.
- **No runtime test of a 2.0.0 client against a 2.1.0 sidecar** exists; the
  compatibility conclusion is based on source inspection and schema probes.
- **No cross-platform baseline run:** only the local Windows checkout
  (`core.autocrlf=true`) and git-blob LF digest were measured; Linux/macOS
  checkout behavior was inferred.
- **No full build/test run of the frozen 2.0.0 suite with the proposed
  constants** (the proposal is unapplied by instruction), so CR-03's failure is
  proven by source assertions, not a modified-tree test run.
- **No real OS process/DoS experiments** (fork bomb, job-object breakaway,
  POSIX setsid escape, disk exhaustion) were run; those findings are
  specification gaps/non-claims, not runtime reproductions.
- **No verification of actual blob-store empty-output behavior or fsync
  semantics** for command output blobs.
- **No review of every Automation/MCP/shell consumer** of `tool.*` event
  payloads; the cited files are the main paths, but a full grep/build is
  required when implementation lands.
