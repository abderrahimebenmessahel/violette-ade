# C3 — Host wiring, execution begin, client negotiation, and skeleton composition

- **Owner:** C3 (execution integration, runtime-host, client-sdk, skeleton composition)
- **Branch / worktree:** `task/cmd-host-wiring` / `D:/Nova ADE-worktrees/cmd-host-wiring`
- **Baseline:** `contracts-v2.1.0` (`6f158efe9eb4a75e58b2136854c3e585f7790ccc`)
- **Owned paths:** `packages/execution/**`, `packages/runtime-host/**`,
  `packages/client-sdk/**`, `packages/skeleton-composition/**`,
  `docs/implementation/C3_HOST_WIRING_COMMAND.md`
- **Shared build metadata:** root `package-lock.json` gained the additive
  `@violette/command-exec` workspace registration and dependency edges for
  `packages/execution` and `packages/skeleton-composition` (same additive
  pattern C1 applied for the new workspace package). No other shared file was
  changed.
- **Frozen paths touched:** none (`packages/contracts`, `packages/conformance*`,
  `packages/runtime-core`, `packages/command-exec`, `apps/**`, `tests/**`, CI,
  `docs/contracts`, `docs/adr`, `docs/decisions`, `docs/integration` unchanged
  in the commit). No contract defect required a `CONTRACT_ISSUE`.
- **Parallel-branch prerequisites:** C3 imports `@violette/command-exec` (C1)
  and calls the C2 `RuntimeCore` `contractVersion` API. Verification for this
  branch was run with local, uncommitted copies of C1's
  `packages/command-exec` and C2's `packages/runtime-core` from their branches;
  both are prerequisites of final integration.

## 1. Implemented behavior

### 1.1 `packages/execution`

- `normalizeArguments(toolName, args, contractVersion = "2.0.0")` is version
  aware: `isToolNameForVersion` rejects `command` for 2.0.0 (`TOOL_NOT_ALLOWED`)
  and accepts it for 2.1.0; command arguments are validated/normalized
  (`command` non-empty single-line ≤8,192 UTF-8 bytes using
  `COMMAND_SINGLE_LINE_PATTERN`, unknown properties rejected, `cwd` via
  `normalizeCommandCwd` with default `.`, `timeoutMs` integer 1,000..600,000
  with default 120,000) and carry `baseContentHash: null`;
  `requiresBaseContentHash` gates write/edit only.
- `buildProposalCore` accepts `contractVersion` (or `scope.contractVersion`) and
  emits proposal cores with that version; `computeProposalHash` accepts the
  2.1 union.
- `verifyStoredProposal` uses the proposal's own `contractVersion`
  (`isSupportedContractVersion`, `isToolNameForVersion`), rejects a scope
  version mismatch, normalizes command arguments under that version, requires
  `baseContentHash` only for write/edit, and never compares legacy
  `CONTRACT_VERSION`. 2.1.0 command proposals verify; 2.0.0 command proposals
  are rejected.
- `ExecutionGateway.execute` (legacy 2.0 path) uses the same version-aware
  verification and keeps 2.0.0 read/write/edit behavior unchanged (including
  host `persistStarted`/`persistFinished` callbacks); command legacy execution
  is refused (command requires the split-lock `begin` path). `signal` is
  accepted on the authorized execution input.
- `ExecutionGateway.begin(request)` is the 2.1 split-lock entry for **all**
  tools:
  - validates proposal/approval binding and version first (thrown mismatches
    stay thrown; preflight failures return
    `{ status: "rejected", error, stage: "preflight", sideEffectPossible: false }`);
  - `read`: `FileMutator.preflightRead` checks path confinement, regular file,
    hard-link, and read range; `started` has null file hashes/temp/pre-image;
    `run` performs the read and returns `tool.finished` (`read_completed`) or a
    `pre_start` failure;
  - `write`/`edit`: `FileMutator.prepareMutation` performs confinement/link/
    base-hash preflight, computes the planned post hash, persists the pre-image
    blob, and returns the exact `ToolStartedPayload` + prepared state;
    `FileMutator.runPrepared` executes temp write/fsync, revalidation, rename,
    dir fsync, post-verify, and patch outside the runtime lock. `STALE_BASE`,
    `PATH_ESCAPE`, `PATH_CHANGED`, `TARGET_NOT_FILE`, `PATH_HARD_LINK`, and
    invalid params map to `tool.failed`/post-rename `tool.outcome_unknown`
    exactly like the legacy protocol;
  - `command`: `preflightCommandExecution` (C1 `@violette/command-exec`) checks
    arguments and realpath cwd inside the task worktree; failures return the
    rejected preflight result. `run(signal, progress)` builds
    `CommandExecutionRequest` (scope, `worktreeRoot` real path, normalized
    arguments, signal, blob writer over the injected `BlobStorePort`, and
    `onProgress: chunk => progress.publish(chunk)`) and calls the injected
    `CommandExecutorPort` exactly once. Outcomes map to `tool.finished`
    (`verification: "process_exit_observed"`, command summary, any exit code),
    `tool.failed` (`COMMAND_TIMEOUT`/`COMMAND_CANCELLED` post-start,
    `COMMAND_SPAWN_FAILED` pre-start, post-start `INTERNAL_ERROR` with summary),
    or `tool.outcome_unknown(reason: "kill_failed")` with null-hash command
    evidence. No retry; no command temp cleanup.
- `ExecutionGatewayOptions` gains optional `commandExecutor` and `platform`
  (defaults `process.platform`). `ToolEventScope` gains optional
  `contractVersion`; `BlobPutResult` gains optional `hash`;
  `ProtocolFailureCode` gains `SCHEMA_VERSION_UNSUPPORTED`.

### 1.2 `packages/runtime-host`

- `RuntimeCore` host interface adds `contractVersion: ContractVersion` to
  `startTask`, `cancel`, `propose`, `decide`, `execute`, `reconcile`, and
  `appendSessionSummary`. `HostedRuntime` gains optional `canon?: CanonPort`
  (already satisfied by `OpenRuntime`/`ComposedRuntime`) for durable run-version
  resolution.
- `SidecarServer`:
  - `violette/initialize` negotiates `"2.0.0" | "2.1.0"`: omitted →
    `"2.0.0"`, a supported requested version is echoed in the result (and
    used for that logical session), anything else →
    `SCHEMA_VERSION_UNSUPPORTED`. Protocol version remains `"2.0"`.
  - forwards the envelope `schemaVersion` as `contractVersion` to every
    RuntimeCore method; `command.task.start` creates the run at the envelope
    version (so the new run's `command.received`/`run.started` and all rows use
    it).
  - resolves the addressed run version from cached task-start results or the
    durable `run.started` row via `runtime.canon.readAll()` (works across
    sidecar restart), and rejects any other command targeting an existing run
    with a mismatched envelope version as `SCHEMA_VERSION_UNSUPPORTED` before
    dispatch (no Canon row).
  - gates `command.tool.propose` with `isToolNameForVersion(runVersion, toolName)`
    instead of legacy `isToolName`: 2.1.0 runs accept `command`, 2.0.0 runs
    reject it with `TOOL_NOT_ALLOWED` details
    `{ toolName, contractVersion: "2.0.0" }` and no Canon row.
  - continues to use the frozen `validateCommandEnvelope` (supported v2/v2.1
    schema sets, `eventEnvelopeError` mapping for unsupported schema versions)
    and scope checks before dispatch.
- `composeRuntime`/`ComposedRuntime` expose the existing `canon` property
  (already part of `OpenRuntime`), so the real sidecar resolves run versions
  from Canon without new RPC methods.

### 1.3 `packages/client-sdk`

- `SidecarClient.initialize()` requests `LATEST_CONTRACT_VERSION` (2.1.0) by
  default; an explicit `{ contractVersion: "2.0.0" }` remains supported and is
  remembered for reconnects. The client accepts the returned negotiated version
  when it is `"2.0.0"` or `"2.1.0"`, rejects any other version as
  `SCHEMA_VERSION_UNSUPPORTED`, and stores it in `session`.
- Every command envelope built by the typed helpers is stamped with the
  negotiated `contractVersion` (`buildCommandEnvelope({ ..., schemaVersion })`).
- `proposeTool` accepts `ToolArguments | CommandToolArguments` (command
  arguments are validated by the runtime boundary, not the client).
- No new RPC methods or wire fields were added.

### 1.4 `packages/skeleton-composition`

- `RealToolGateway` implements the versioned gateway:
  - `propose` computes `ProposalCore` with the ToolScope `contractVersion`,
    normalizes arguments under that version, stores the proposal blob, sets
    `targetPath` to `cwd` for command, emits `tool.proposed` at the run version,
    and emits the content-free command approval summary
    `command (cwd: <cwd>, timeoutMs: <timeoutMs>)`. `read` remains policy
    approved; write/edit/command await explicit user approval.
  - `decide`/`execute`/`reconcile` stamp every emitted row from the run's
    ToolScope version and verify the proposal version.
  - `begin(input)` loads the durable proposal + approval, verifies the hash and
    run version, calls `ExecutionGateway.begin`, maps preflight rejections
    through, and wraps `run(signal, progress)` with the legacy crash points
    (`tool.after_receipt`, `tool.read_after_started`,
    `tool.after_started_persist`, `tool.before_finished_persist`). `run`
    executes outside the runtime lock with the runtime-owned progress sink.
  - `reconcile` for command is `user_decision` only with null file hashes,
    `tempPresent: false`, and no temp cleanup; non-command reconciliation keeps
    the existing evidence/cleanup behavior. All rows use the run version.
  - `execute` keeps the legacy 2.0.0 host-callback path and passes `signal`
    through.
- Factories wire `createCommandExecutor()` (C1 `@violette/command-exec`) into
  `RealToolGateway` by default; `buildRuntimeComposition` /
  `createFactoryState` accept an injected `commandExecutor` for deterministic
  tests. Blob writes go through `CompositionBlobs` to the task blob store;
  `ExecutionGateway` receives `projectRoot` (task worktree root), `canon`,
  `transport`, `audit`, and hooks.
- A6 real conformance target: `realConformanceTarget` now exposes
  `contractVersions: ["2.0.0", "2.1.0"]` and `capabilities.command: true`;
  `createRealSystem`/`RealConformanceSystem` accept an optional
  `contractVersion` (default `"2.0.0"` so all existing 2.0.0 scenarios are
  unchanged) and per-call `contractVersion` overrides on
  `startTask`/`propose`/`decide`/`execute`/`cancel`/`reconcile`/
  `appendSessionSummary`. `createRealSystem`, `RealConformanceSystem`,
  `RealSystemOptions` are exported from `@violette/skeleton-composition/a6`.
- E2E-only deterministic provider: `E2E_COMMAND_MARKER = "[command-tool]"`;
  a 2.1.0 prompt containing it emits one `command` tool call with
  `E2E_COMMAND_TEXT = node -e "process.stdout.write('command-ok')"`, cwd `"."`,
  timeout 60,000, then completes after the approved result is projected back.
  `E2E_CANCEL_MARKER` behavior and the default read→write→complete flow are
  unchanged. The normal bundle still contains no deterministic provider; the
  E2E bundle (`dist-e2e/index.js`, `__VIOLETTE_E2E_PROVIDER__=true`) exports
  the provider factory and marker constants. `COMPOSITION_PACKAGES` includes
  `@violette/command-exec: "0.5.0"`.

## 2. Exact composition exports (for C4/C5)

### `@violette/execution`

- `ExecutionGateway`:
  - `execute(request: AuthorizedToolExecution): Promise<ToolExecutionOutcome>`
    (legacy 2.0 path, read/write/edit; accepts `signal`);
  - `begin(request: AuthorizedToolExecution): Promise<ToolBeginResult>`
    (2.1 split-lock: `{status:"rejected", error, stage:"preflight",
    sideEffectPossible:false}` or `{status:"started", started, run(signal,
    progress?)}`).
- `ExecutionGatewayOptions`: `{ projectRoot, blobs, host, audit?, hooks?,
  commandExecutor?: CommandExecutorPort, platform?: NodeJS.Platform }`.
- `FileMutator`: adds `preflightRead(proposal)`,
  `prepareMutation(proposal, {toolCallId, commandId})`, `runPrepared(proposal,
  prepared)`; `PreparedMutation` is exported.
- `normalizeArguments(toolName, rawArguments, contractVersion = "2.0.0")`,
  `buildProposalCore({ scope, toolName, normalized, contractVersion? })`,
  `verifyStoredProposal`, `computeProposalHash`, `targetPathOfArguments`.
- `ToolEventScope.contractVersion?: ContractVersion`; `AuthorizedToolExecution`
  accepts `StoredProposal<ToolArguments | NormalizedCommandToolArguments>` and
  optional `signal`; `BlobPutResult.hash?`.

### `@violette/runtime-host`

- `RuntimeCore` methods all accept `contractVersion: ContractVersion`
  (host-side interface in `composition/types.ts`).
- `HostedRuntime.canon?: CanonPort`.
- `SidecarServer` behavior as §1.2; `runSidecarHost` unchanged.
- `StreamSource`/`HostedRuntime.streams` already forwards ephemeral
  `StreamFrame`s (including `tool.progress`) over `violette/event`.

### `@violette/client-sdk`

- `SidecarClient.initialize(params?: { contractVersion?: string; protocolVersion?: string })`
  defaults to `"2.1.0"` and accepts negotiated `"2.0.0" | "2.1.0"`.
- Envelopes built by `startTask`, `cancelRun`, `proposeTool`, `decideTool`,
  `executeTool`, `reconcileTool`, `appendSessionNote` carry the negotiated
  `schemaVersion`; `proposeTool` accepts command arguments.
- `InitializeResult.contractVersion` is the negotiated version.

### `@violette/skeleton-composition`

- Root (`dist/index.js`): unchanged production `createRuntimeComposition(config)`
  now wires the real command executor into `RealToolGateway`. Also exports
  `buildRuntimeComposition({ commandExecutor?, faults?, reconcilePolicy?,
  sizeWarningBytes?, retainFromSeq?, secrets?,
  interruptNonTerminalRunsOnInit? }) -> { composition, state, streams }`,
  `createFactoryState`, `makeFactories`, `RealToolGateway`, `StreamHub`,
  `openCanon`, `RealCanon`, `createBlobStore`, `CompositionBlobs`,
  `createRuntimeFactory`.
- `@violette/skeleton-composition/a6` (`dist/a6/index.js`): `realConformanceTarget`
  (`contractVersions`, `capabilities.command`), `createComposition`,
  `createRealSystem({ dir, contractVersion?, ...CreateSystemOptions })`,
  `RealConformanceSystem` (instance `contractVersion`, optional per-call
  `contractVersion`), `RealSystemOptions`, plus existing `COMPOSITION_*`
  constants.
- E2E bundle (`dist-e2e/index.js`): exports `E2E_COMMAND_MARKER`,
  `E2E_COMMAND_TEXT`, `E2E_CANCEL_MARKER`, `E2E_PROVIDER_ID`,
  `E2E_PROVIDER_MODEL`, `E2E_TARGET_PATH`, `E2E_AFTER_TEXT`,
  `createE2eProviderFactory`, `isE2eProviderConfig`, `createRuntimeComposition`.
  The normal bundle remains free of the deterministic provider and the
  `[command-tool]`/`command-ok` strings.

## 3. Integration notes for C4 (UI/backend) and C5 (verification)

- **Negotiation:** Start the sidecar/client with `initialize()` (client default
  now requests 2.1.0; the sidecar echoes requested `2.0.0`/`2.1.0` and defaults
  omitted to `2.0.0`). Explicit 2.0.0 sessions stay on 2.0.0 runs and receive
  only 2.0.0 rows; mixed-version subscriptions remain unsupported.
- **Command flow:** `command.task.start` with 2.1.0 schemaVersion creates a
  2.1.0 run; `command.tool.propose` with `toolName: "command"` is accepted only
  for a 2.1.0 run at the sidecar boundary. The proposal is `awaiting_approval`;
  render the exact command from the local proposal blob, never from
  `tool.approval_requested.summary` (which is content-free). Approval is
  `command.tool.decide` (`approve` → durable `approvedBy: "user"`), execution is
  the separate `command.tool.execute`; `AgentLoopOptions.approve` is never
  invoked for command by RuntimeCore. Deny is terminal; no retry/remember/allow
  surfaces.
- **Results/projection:** `ToolExecuteResult` carries
  `command: CommandResultSummary | null` with metadata only; raw stdout/stderr
  are task-local blobs (`CommandResultSummary.stdout/stderr.blob.ref`).
  `tool.progress` StreamFrames arrive as ephemeral `violette/event`
  (`durable:false`, `subscriptionId:null`, `schemaVersion:"2.1.0"`, payload
  `{message, toolCallId, channel, chunkSeq}`); durable completion authority is
  `provider.message_completed`/`tool.finished`/`run.completed` as before.
- **Cancellation/reconciliation:** Stop is the durable `command.run.cancel`
  (already wired). Mid-command cancel returns `tool.failed` with
  `COMMAND_CANCELLED` (or `tool.outcome_unknown(kill_failed)` for kill
  failure) and then `run.cancelled`; no new RPC methods. Reconcile command with
  `command.tool.reconcile`; it is always `user_decision` (`mode:
  "user_decision"`), no hash evidence/cleanup, and remains available for a
  terminal run's unresolved command (REC-14).
- **2.1-only UI gating:** Session `initialize.contractVersion === "2.1.0"` with
  a 2.1.0 run enables the command tool/approval card; 2.0.0 sessions/runs never
  offer it and a command proposal is rejected `TOOL_NOT_ALLOWED`.
- **C5 target usage:** Use `realConformanceTarget` (2.1.0 capability exposed via
  `capabilities.command` and `contractVersions`), `createRealSystem({ dir,
  contractVersion: "2.1.0" })`, or per-call `contractVersion` on the system for
  2.1 scenarios; existing `create({ dir })`/no-version calls keep 2.0.0
  behavior. For deterministic provider checks, use the E2E bundle and a prompt
  containing `[command-tool]` (emits command `node -e
  "process.stdout.write('command-ok')"`); the normal bundle refuses fake
  providers.
- **In-process deterministic executor:** Use
  `buildRuntimeComposition({ commandExecutor: fakePort })` and open with the
  external `storageRoot`/`canonDir`/`blobDir`/`projectRoot` layout; the fake
  port receives the real `CommandExecutionRequest` (including `scope`,
  `worktreeRoot`, `arguments`, `signal`, blob writer, `onProgress`).
- **Crash/fault hooks:** Split-lock `begin` maps the existing composition fault
  points (`tool.after_receipt`, `tool.read_after_started`,
  `tool.after_started_persist`, `tool.before_finished_persist`) onto the
  runtime-owned append boundaries; 2.0.0 legacy paths retain their existing
  hook behavior.
- **Build/install:** `@violette/execution` and `@violette/skeleton-composition`
  declare `@violette/command-exec: file:../command-exec`; root
  `package-lock.json` was updated additively for the workspace link/dependency
  edges. After merging C1 (`packages/command-exec`) and C2
  (`packages/runtime-core` `contractVersion` API), run a root `npm install`
  (Node 22.24.0) to link workspaces before building/packaging.

## 4. Tests and results

Executed with pinned Node 22.24.0 (workspace installed with `npm install`,
temporary local C1 `packages/command-exec` and C2 `packages/runtime-core`
overlays; verify/restore before commit):

| Package | Command | Result |
|---|---|---|
| `@violette/execution` | `npm test` (build + `node --test dist/test`) | **65 pass, 0 fail, 3 skipped** (68 tests; 3 POSIX-only baseline skips) |
| `@violette/client-sdk` | `npm run typecheck && npm test` | **11 pass, 0 fail** (2 suites) |
| `@violette/runtime-host` | `npm test` | **39 pass, 0 fail, 1 skipped** (40 tests; Electron test skipped without `VIOLETTE_ELECTRON_BIN`) |
| `@violette/skeleton-composition` | `npm run typecheck && npm test` | **39 pass, 0 fail, 1 skipped** (40 tests; Electron test skipped without `VIOLETTE_ELECTRON_BIN`) |

New/changed coverage:

- `packages/execution/test/begin.test.ts` (8 tests): 2.1 command argument
  normalization/rejection + 2.0 rejection; `verifyStoredProposal` accepts 2.1
  command and rejects 2.0/scope mismatch; `begin` preflight rejections
  (`STALE_BASE`, `TARGET_NOT_FILE`, `PATH_ESCAPE`, read range, command cwd
  missing/file/escape) with no `tool.started`/side effects; `begin` read/write
  started payloads and `run` execution without legacy host callbacks; write
  race after started (`pre_start` STALE_BASE); command executor request shape,
  blobs writer, signal, progress sink, and outcome mapping
  (finished/exit 7/timeout/cancel/spawn_failed/post-start internal/kill_failed);
  proposal/approval mismatch throws with no executor call.
- `packages/client-sdk/test/client.test.ts` (11 total): default 2.1.0 request,
  negotiated-version acceptance for 2.0.0/2.1.0 responses, envelope stamping
  with negotiated version, unsupported initialize result rejection.
- `packages/runtime-host/test/unit/server.test.ts` (new cases): default
  initialize → 2.1.0 for the updated client plus explicit 2.0.0/2.1.0
  negotiation; envelope `schemaVersion` forwarding to all RuntimeCore commands;
  run-version mismatch rejection (`SCHEMA_VERSION_UNSUPPORTED`) with no
  dispatch; 2.0.0 `command` proposal rejected `TOOL_NOT_ALLOWED` at the
  boundary with no dispatch; version forwarding assertions for all seven
  commands. Existing e2e stdio/backpressure/process-death tests explicitly
  negotiate 2.0.0 against the frozen reference composition.
- `packages/skeleton-composition/test/command.test.mjs` (5 tests): A6 target
  2.1 capability/2.0 default; real 2.1 command propose/approve/execute with
  real `command-exec`, blob storage, event version stamping, content-free
  approval summary, no raw command/output in Canon; real preflight rejection
  (`tool.failed` preflight, no `tool.started`); real cancellation/tree kill;
  injected deterministic executor via `buildRuntimeComposition` verifying
  `tool.progress` frames (2.1.0, `durable:false`, payload) and command results.
- `packages/skeleton-composition/test/command-sidecar.test.mjs` (3 tests): real
  stdio sidecar 2.1.0 command propose/decide/execute, cancel, event version
  stamping, content-free Canon, clean restart with seq continuity, duplicate
  execute replay and mismatched-version rejection after restart; explicit
  2.0.0 sidecar rejection of command proposal with no row; real stdio cancel
  mid-command with tree kill and terminal ordering.
- `packages/skeleton-composition/test/e2e-provider.test.mjs` (4 tests): normal
  bundle has no deterministic provider/command markers; E2E bundle exports
  them; E2E deterministic provider emits the command tool call on
  `[command-tool]`, pauses for user approval, executes through real
  `command-exec`, records the 4 KiB projection, and completes the run.

## 5. Deviations / notes (non-blocking)

- `RuntimeCore` host interface marks `contractVersion` required, while the
  parallel C2 branch types it optional (default 2.0.0) for frozen 2.0 callers.
  C3 always passes the envelope/session version; when C2 merges the optional
  signature accepts it unchanged.
- `SidecarServer` resolves the addressed run contract version from a cached
  task-start result or `runtime.canon.readAll()` (`run.started`); if neither is
  available (a bare fake runtime with no Canon and no prior start through this
  server) it falls back to the envelope version, leaving the final run-version
  check to RuntimeCore. Real composition/reference/fake runtimes expose
  `canon`/start results and take the strict path (covered by tests including
  restart).
- The A6 `realConformanceTarget` type is widened with additive
  `contractVersions` and `capabilities.command`; the frozen conformance
  `TargetCapabilities`/`CreateSystemOptions` interfaces were not modified and
  existing 2.0.0 scenario behavior/defaults are unchanged.
- `ExecutionGateway.begin` reports a missing command executor as a fail-closed
  preflight rejection (`INTERNAL_ERROR`, no spawn); the production composition
  always injects `createCommandExecutor()`.
- Command cwd preflight is run in `begin` (`ToolBeginRejected` on failure); a
  race that changes the cwd between `begin` and `run` is reported by
  `command-exec` as a post-started `pre_start` failure (stage normalized from
  `preflight` to `pre_start` because `tool.started` is already durable).
- Legacy `ExecutionGateway.execute` refuses a command proposal (command uses
  `begin`); this preserves the frozen 2.0.0 `execute` entry path without
  pretending a split-lock command executed under the legacy host protocol.
- Root `package-lock.json` dependency-edge update is included because CI uses
  `npm ci`; it is additive and overlaps C1's workspace-registration lines.
