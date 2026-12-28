# C4 — Command Tool UI: Implementation Report

- **Owner:** C4 (`task/cmd-ui`)
- **Baseline:** tag `contracts-v2.1.0` / commit `6f158efe9eb4a75e58b2136854c3e585f7790ccc`
- **Application:** `apps/ade/**` (shell extension `@violette/ade-shell`)
- **Contract:** `2.1.0` (command tool), RPC protocol `2.0`, Canon format `2.0.0`
  (frozen files untouched)
- **Date:** 2026-12-28
- **Status:** implemented, unit-tested, committed on `task/cmd-ui`

---

## 1. Scope delivered

### 1.1 Trusted command proposal reader (backend-only)

- `src/node/command-proposal-reader.ts`
  - `CommandProposalReaderImpl` implements `CommandProposalReader`
    (`COMMAND_TOOL_INTERFACE.md` §5).
  - Input is `{ sessionTaskId, toolCallId, proposalRef, expectedProposalHash }`.
    The trusted selected-task session supplies `sessionTaskId`; a renderer
    request carrying its own `taskId` is refused by
    `server.getCommandProposalForSession` (`PATH_ESCAPE`).
  - Validates `proposalRef` as a 64-hex SHA-256 ref, reads only that task's
    blob directory (`src/node/command-blob.ts`: realpath containment, symlink
    escape refusal, content-address verification), parses the canonical stored
    proposal, verifies kind/version/tool/scope/arguments (`command`, `cwd`,
    `timeoutMs` normalization and single-line/control-character rules),
    recomputes the canonical `ProposalCore` hash (`canonicalProposalJson` /
    `computeCommandProposalHash`, mirroring
    `packages/contracts/src/canonical-json.ts`) and compares it with both
    `expectedProposalHash` and the stored `proposalHash`.
  - Returns `{ ok: true, detail: CommandProposalDetail, proposalRef }` with
    only the display fields (`taskId`, `toolCallId`, `proposalHash`, `toolName`,
    `contractVersion`, `normalizedArguments`, `baseContentHash: null`,
    `createdAt`). Missing blob → `PROPOSAL_NOT_FOUND`; bad ref →
    `PATH_ESCAPE`; any hash/scope/argument mismatch → `PROPOSAL_HASH_MISMATCH`.
- `TaskSupervisor.readCommandProposal(sessionTaskId, input)` and
  `AdeBackendServer.getCommandProposalForSession(session, input)` bind the read
  to the connection's selected task (`session.selectedTaskId` in multi-task;
  the legacy project's sole task in legacy mode) and additionally require the
  durable command proposal in that task's snapshot for the same tool call/hash.
  It never searches another task and is not exposed on the runtime wire or
  Automation API.

### 1.2 Command output excerpt reader (backend-only)

- `src/node/command-output-reader.ts`
  - Reads stored stdout/stderr blob prefixes for the selected task only,
    enforces content-address verification (`OUTPUT_NOT_FOUND`,
    `OUTPUT_HASH_MISMATCH`, `PATH_ESCAPE`), decodes UTF-8 with replacement
    characters, applies the shared heuristic redaction
    (`src/common/command-redaction.ts`: provider/cloud/GitHub/Slack/PEM keys,
    bearer/basic auth, `api_key`/`token`/`secret`/`password` assignments, URL
    credentials), and bounds each excerpt to
    `COMMAND_UI_EXCERPT_MAX_BYTES` (8 KiB) at UTF-8 boundaries.
  - Null blobs (persistence failure) yield `null` excerpts while the durable
    summary truncation flags still reach the UI.
  - `TaskSupervisor.readCommandOutput` and
    `AdeBackendServer.getCommandOutputForSession` scope reads to the selected
    task's snapshot tool command summary.

### 1.3 Command approval card

- `src/common/command-view-model.ts` implements the §6 view-model types and
  builders (`CommandApprovalCardView`, `CommandTranscriptView`,
  `CommandReconciliationView`, `COMMAND_RISK_NOTICE`, `CommandBadge`,
  `buildCommandApprovalCardView`, `buildCommandTranscriptView(s)`).
- `src/browser/command-widgets.tsx` (`CommandApprovalCard`) renders:
  - the exact single-line command from the verified blob verbatim in a
    scrollable monospace `<pre>` (`white-space: pre-wrap`, no ellipsis, no
    truncation, React text escaping so no HTML/markdown interpretation);
  - normalized `cwd`, resolved path inside the worktree, fixed shell
    invocation (`cmd.exe /d /s /c` or `/bin/sh -c`), effective `timeoutMs` with
    the maximum noted, full `proposalHash`, `base: not applicable`, the exact
    no-sandbox/no-quota `COMMAND_RISK_NOTICE`;
  - Approve/Deny buttons. Approve is disabled when the blob is
    missing/mismatched (`PROPOSAL_NOT_FOUND` / `PROPOSAL_HASH_MISMATCH`),
    loading, unbound, archived, busy, or the task has unresolved outcomes.
    Deny remains possible while the exact approval binding is valid even if the
    blob is unverifiable. There is no policy/allow/remember/retry/terminal
    action.
- `src/browser/task-ui-controller.ts` loads and caches the proposal detail via
  the selected-task-scoped service method, validates that the returned detail
  belongs to the displayed task/tool/proposal hash, sanitizes it to the exact
  `CommandProposalDetail` shape, and clears cached state on task selection.
  `decideCommandTool` re-checks binding + verified integrity before delegating
  to the existing `decideTool` → decide + execute flow (no new approval path).
- `MultiTaskApprovalCard` continues to handle read/write/edit; command
  approvals are routed to `CommandApprovalCard` in both the multi-task console
  and the legacy single-task console (`src/browser/widget.tsx` also loads the
  verified detail/output for command tools through `AdeRuntimeClient`).

### 1.4 Transcript, live progress, and reconciliation

- `src/common/view-model.ts` (`TaskStore`) now accepts frozen 2.1.0 events:
  - stores `proposalRef`, `command` result summary on `tool.finished`/
    `tool.failed`, and `kill_failed`/typed command error codes;
  - accepts `tool.progress` stream frames (2.1.0 payload extensions) while the
    command is executing, buffers them briefly if they overtake
    `tool.started`, dedupes by `(toolCallId, channel, chunkSeq)`, bounds live
    output, and clears it on every durable terminal tool event (`finished`,
    `failed`, `outcome_unknown`, `denied`, `cancelled`, `aborted`, `reconciled`)
    and on run terminalization. Late progress after completion cannot recreate
    live output. Legacy 2.0.0-shape progress frames (no tool attribution) are
    ignored.
- `CommandTranscriptCard` (`src/browser/command-widgets.tsx`) renders:
  - the command text (from the verified local blob; unavailable otherwise);
  - `statusLabel`: non-zero exits remain completed results (`Exited 7`), and
    timeout/cancel/spawn/preflight failures show `Timed out`,
    `Cancelled (COMMAND_CANCELLED)`, `Spawn failed (COMMAND_SPAWN_FAILED)`,
    `Failed (<CODE>)`; never "committed"/"success" for non-zero exits;
  - exit code, durationMs, termination badge (`exited`, `timed_out`,
    `cancelled`, `spawn_failed`), and badges `timed_out`, `cancelled`,
    `outcome_unknown`, `truncated`, `redacted`, `projection_truncated`;
  - typed `tool.failed` error code/message;
  - ephemeral live stdout/stderr while running (removed on durable completion);
  - separate bounded, redacted stdout/stderr excerpts with truncation/redaction
    flags and the durable projection metadata; no raw-output viewer;
  - the `outcome_unknown` reconciliation panel: design wording
    ("Outcome unknown — the command may have run or may still be running; no
    automatic retry. Inspect the worktree, then record your decision."), hash
    evidence explicitly not applicable, cwd evidence only (base/planned/observed/
    pre-image/temp all not applicable), no-auto-retry wording, "Mark effects
    occurred"/"Mark no effects" selection, optional note, explicit confirmation,
    and a UI-generated `decisionId` via the existing shell reconciliation path.
    Resolved state shows the user decision/decisionId. Terminal-run unresolved
    commands remain reconcilable; task mutating controls are disabled while
    unresolved (start-run gate and approval cards) while reads remain available.
- Command tool events are grouped into one command transcript card in the
  task transcript (raw command tool event lines are suppressed); legacy 2.0.0
  read/write/edit rendering is unchanged.

### 1.5 Contract 2.1.0 negotiation and 2.0.0 compatibility

- `src/common/contracts.ts` adds the frozen 2.1.0 projection (types/constants:
  `CONTRACT_VERSION_2_1_0`, `LATEST_CONTRACT_VERSION`,
  `SUPPORTED_CONTRACT_VERSIONS`, `ContractVersion`, command argument/result
  shapes, `ToolName` including `command`, `process_exit_observed`,
  `kill_failed`, command error codes, `ToolState`, progress payload
  extensions). Legacy 2.0.0 exports and `EVENT_TYPES`/`COMMAND_TYPES` remain
  unchanged; `test/contract-parity.test.ts` stays green.
- `src/node/runtime/client-sdk-adapter.ts` negotiates
  `LATEST_CONTRACT_VERSION` (2.1.0) first via
  `negotiateRuntimeInitialize`; a legacy 2.0.0-only sidecar answering
  `SCHEMA_VERSION_UNSUPPORTED` is retried once with `2.0.0`, preserving frozen
  2.0.0 sidecar compatibility. Supported negotiated versions are both accepted.
- `src/node/runtime/host.ts`:
  - `command.task.start` and all commands use the negotiated run-scoped
    contract version (`commandEnvelopeSchemaVersion`), so 2.1.0 sessions create
    2.1.0 runs;
  - for an existing run, the envelope version follows the run's recorded
    `run.started` version (`TaskStore.runContractVersion`), so historical 2.0.0
    runs in a pre-upgrade Canon stay 2.0.0 command-free while new runs are
    2.1.0;
  - the tool catalog diagnostic reports `command` only for 2.1.0 sessions;
  - connection platform is recorded for the fixed-shell display label.
- `TaskStore` version policy: a 2.0.0 session fails closed on any 2.1.0
  row/frame (`unsupported-version`), a 2.1.0 session accepts its 2.1.0 runs and
  historical 2.0.0 rows, every run-scoped row is checked against its run's
  version, and a 2.0.0 event naming the `command` tool is always invalid.
- `AdeRuntimeHost` sets the store's negotiated version after initialize; the
  multi-task controller passes each task's connection version when creating
  its renderer store.

### 1.6 E2E template hooks and normal-build separation

- `e2e/browser/e2e-control.ts` (designated E2E build template only) gains
  command approval scenario hooks:
  - `proposeCommand` / `mtProposeCommand` (calls the E2E-gated backend
    `proposeCommand` under the normal approval flow; the normal build refuses
    it via `assertE2eEnabled`);
  - `mtCommandApprovalCard`, `mtCommandText`,
    `mtApproveCommandViaUi`, `mtDenyCommandViaUi`;
  - `mtCommandTranscript` (phase/status/termination/exit code/duration/badges/
    excerpts/live/reconciliation);
  - `mtReconcileCommandViaUi` (choose resolution, optional note, confirm);
  - `ready()` accepts the negotiated 2.1.0 contract version in addition to
    2.0.0.
- Normal-build stubs (`src/common/e2e-build.ts` with `E2E_BUILD = false`,
  `src/browser/e2e-contribution.ts`, `src/node/e2e/control.ts`,
  `src/node/automation/e2e-control.ts`) are untouched; the normal package still
  installs no E2E control surface. E2E templates typecheck when staged as the
  E2E build and were restored afterwards.

---

## 2. Tests and verification

All offline/deterministic; no test or assertion was weakened.

New app tests (`apps/ade/packages/ade-shell/test/`):

- `command-proposal-reader.test.ts` — verified detail shape, missing blob,
  malformed/path-escaping refs, tampered bytes/fields, wrong expected hash,
  cross-task store/scope/spoofed resolver refusal, caller-taskId guard,
  non-normalized arguments/unknown fields.
- `command-output-reader.test.ts` — redacted excerpts, 8 KiB UTF-8-boundary
  bounding and truncation flags, missing/corrupt/escaping blobs, null blobs,
  cross-task refusal, shared redaction shapes.
- `command-view-model.test.ts` — approval card fields/risk notice/shell/resolved
  path, missing/mismatched/loading/spoofed integrity, binding/archived/unresolved
  disabling, non-zero exit (`Exited 7`, never committed/success), timeout,
  cancellation (`Cancelled (COMMAND_CANCELLED)`), spawn failure, preflight
  failure, badges/truncation/redaction/projection, live progress carry/clear,
  reconciliation cwd evidence/wording/resolved state, no policy approval path.
- `command-widgets.test.tsx` — verbatim/escaped command rendering (no
  HTML/markdown/truncation/ellipsis), risk notice, disabled Approve on
  missing/hash mismatch with typed code while Deny stays possible, transcript
  non-zero exit/duration/excerpts/badges, live progress shown/cleared, full
  reconciliation wording/buttons/resolved state, transcript grouping/hiding raw
  command event lines.
- `command-store.test.ts` — 2.1.0 command lifecycle metadata, progress
  display/dedupe/buffering/clearing, failed/timeout typed codes,
  `kill_failed`/reconciliation, mixed-version fail-closed policy, historical
  2.0.0 rows in a 2.1.0 session with 2.0.0 runs command-free.
- `command-ui-controller.test.ts` — selected-task-only proposal reads with no
  caller `taskId`, missing/hash-mismatch/cross-task detail handling,
  approve-requires-verified while deny works, decide→execute delegation
  unchanged, output read caching, progress flow/clearing through controller.
- `command-version.test.ts` — 2.1.0-first negotiation, single 2.0.0 fallback,
  non-version error propagation, run-scoped envelope schema version, versioned
  tool catalog.

Test helper updates: `test/task-fixtures.ts` (optional event schemaVersion,
task contractVersion/platform overrides) and `test/task-fake-backend.ts`
(command proposal/output/proposeCommand hooks, call recording).

### Commands and results (on the final tree)

- `apps/ade`: `npm run test:unit` → **249 tests, 249 pass, 0 fail**
  (including all 206 pre-existing 2.0.0 tests, `real-sidecar` negotiation
  fallback, and the 43 new tests above; the count includes the extra store test
  added after the first run).
- Root: `npm run test:unit` → **56 tests, 56 pass, 0 fail**
  (`automation-surface`, contract/parity/security scans unchanged).
- Root: `npm run build` → all 17 workspaces built, including the
  `tests/tsconfig.host.json` host build of the modified shell sources.
- Typechecks: `tsc -p apps/ade/packages/ade-shell/tsconfig.json --noEmit` and
  `tsconfig.test.json` clean; E2E template staged typecheck clean, then
  normal-build sources restored.

---

## 3. Notes, deviations, and contract issue

- Additive UI-only fields beyond `COMMAND_TOOL_INTERFACE.md` §6:
  `CommandApprovalCardView.{loading, canDeny, integrityError, proposalRef,
  summary}` and `CommandTranscriptView.{error, liveProgress}`. Required §6
  fields keep their exact names/types.
- Shell service/RPC additions are optional methods on the existing shell
  interfaces (`getCommandProposal`, `getCommandOutput`, E2E-gated
  `proposeCommand`); no runtime wire event/command/RPC method was added.
- `CommandReconciliationView.taskBlocked` is true only while the command's
  outcome is unresolved (the task's unresolved-outcome set is non-empty); a
  resolved command shows its user decision and decisionId.
- **CONTRACT_ISSUE (TS surface, low):** frozen
  `packages/contracts/src/commands.ts` declares
  `ToolProposePayload.arguments: ToolArguments` and
  `CommandPayloads["command.tool.propose"].arguments: ToolArguments`, while the
  frozen v2.1 schema accepts normalized command arguments. A typed
  `command.tool.propose` envelope with `toolName: "command"` therefore does not
  typecheck without a cast even though the wire schema accepts it.
  Reproduction: assign `{ toolName: "command", arguments: { command: "echo hi",
  cwd: ".", timeoutMs: 120000 } }` to `CommandPayloads["command.tool.propose"]`
  in a file importing `@violette/contracts` (`tsc` reports that
  `NormalizedCommandToolArguments` is not assignable to `ToolArguments`). The
  shell keeps the wire payload typed via its local projection/cast and does not
  modify frozen files; runtime/schema behavior is unaffected. Left for the
  contract owners to decide whether a 2.1 typing alias is needed.

## 4. Out of scope (other owners)

- `packages/runtime-core/**`, runtime host sidecar, command executor,
  composition wiring, client-sdk, runtime-host RPC, proxy Command envelope
  plumbing (C1/C2/C3) — not modified.
- Root `tests/**`, CI, frozen contract/schema/ADR/decision/integration docs —
  not modified.
- Packaged E2E evidence against a real 2.1.0 sidecar (C5 verification) — hooks
  provided; no packaged artifact was produced by C4.
