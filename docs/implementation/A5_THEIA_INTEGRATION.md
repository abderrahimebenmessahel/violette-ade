# A5 — Theia/Electron Walking Skeleton: Implementation Report

- **Owner:** A5 (`agent/a5-theia-integration`)
- **Baseline:** tag `contracts-v2.0.0` / integration `1185dda`
- **Application:** `apps/ade/**` (only tree changed by A5)
- **Contract:** `2.0.0`, RPC protocol `2.0`, Canon row/frame `2.0.0` (read-only)
- **Status:** unsigned packaged walking skeleton with test-only runtime; real
  A1–A4 composition **not yet performed**
- **Date:** 2026-12-14

---

## 1. Implemented behavior

### 1.1 Application foundation

- Theia `1.77.1`, Electron `45.4.1`, Node `22.24.0`, npm `10.9.9`, TypeScript
  `5.9.3`, electron-builder `26.18.0`; exact-pinned in
  `apps/ade/package-lock.json`.
- TypeScript is compiled to JavaScript (`build:extension`) before the Electron
  build; production does not use Node type stripping.
- No `Module._load` patch, fake native binary, drivelist shim,
  `VIOLETTE_GATE_ALLOW_PREBUILT`, or default fake runtime. `verify:no-gate-hacks`
  scans application source and PE headers.
- Native requirements are explicit in `scripts/prepare-native.mjs`: Visual
  Studio 2022 Build Tools + Windows SDK are required. The script refuses
  prebuilt substitutes.

### 1.2 Walking-skeleton UI

- One local project restored from `VIOLETTE_STATE_DIR/last-project.json`, opened
  through the Theia folder dialog.
- One task (`main` by default), sequential runs, exactly one active run. Runs
  are retained by `runId`; a run list lets the user view all runs or one run.
- Composer starts a new run with the user message. The transcript renders
  durable user/assistant messages, provider turn state, run transitions, tool
  proposals, approval requests, execution, failures, reconciliation, and
  ephemeral stream text when a producer supplies it.
- Approve/Deny controls are bound to the exact `toolCallId` and `proposalHash`,
  and show the full proposal and base-content hashes. Approval is single-use at
  the runtime; a stale window receives a typed error and converges through the
  event stream.
- Monaco opens a real file and a side-by-side diff from `ReviewService` data;
  review content is held in Theia in-memory resources, not written into the
  project.
- Theia's user terminal is included and is not connected to agent tool
  execution.
- No browser preview, MCP, multi-project UI, or agent bash control exists.

### 1.3 Safety-critical UI states

- `tool.outcome_unknown` produces a mandatory, task-scoped unresolved-outcome
  panel showing target path, base hash, planned post hash, observed hash,
  pre-image ref, and temp-file presence.
- The panel states explicitly that **cancelling the run does not resolve the
  unknown side effect**, and reconciliation never re-executes the mutation.
  Reads, cancellation, and reconciliation remain available while blocked;
  mutation is refused by the runtime.
- Stale base and external modification produce a visible `STALE_BASE` state with
  `sideEffectPossible = false` and "nothing was written" wording.
- A successful write/edit is labelled **"committed in the running system"**,
  with the honest `directorySync` value (`unsupported_platform` on Windows).
  No power-loss durability is claimed.
- Approval expiry copy says "never" because contract 2.0.0 has no expiry.

### 1.4 Runtime connection

- One UI-side port (`AdeBackendService`, `RuntimeClientSdk`) and one adapter
  module (`node/runtime/client-sdk-adapter.ts`) speak the frozen RPC. No second
  event schema or wire protocol exists in A5.
- Durable events are accepted only in ascending, contiguous `seq`; duplicates
  are ignored, out-of-order events are buffered until the gap fills. The shell
  never appends an event or allocates `seq`.
- Commands are built in the backend with UUID `commandId` and RFC3339 UTC
  timestamps. Approval is re-checked against the pending proposal before send;
  the runtime remains the authority.
- Sequential follow-up runs use a new `runId`; terminal run records are retained.
- A test-only adapter is used by the packaged tests; it is not the default path.

### 1.5 Lifecycle

- The Theia backend owns the sidecar lifetime. The Electron main process
  supervises the Theia backend on the learned port and reuses the main-process
  Electron security token; no token reaches the renderer.
- Backend restart: renderer reconnects on the same port, refreshes state, and
  resubscribes with `afterSeq = last applied seq` through the real runtime path.
  There is no page reload and no duplicate rendering; boot marker and
  `timeOrigin` survive the restart.
- Sidecar restart: bounded backoff, reinitialize, resubscribe from the last
  applied seq; `runtime.restarted` is observed and seq continues.
- Single-instance routing remains Theia's; a second launch with `--violette-task`
  opens another window scoped to that task. Window routing is carried in the
  `violetteTask` query parameter. Only one task exists in the product, so any
  mismatched route is rejected with `INVALID_PARAMS`.
- The test runtime exits when `VIOLETTE_PARENT_PID` dies. A3 must implement the
  same parent-death guarantee.

### 1.6 Packaged behavior

- Unsigned Windows `--dir` package produced at
  `apps/ade/dist-release2/win-unpacked/Violette ADE.exe` (not committed).
- The sidecar is launched as an out-of-process Node process using
  `process.execPath` with `ELECTRON_RUN_AS_NODE=1`, `shell: false`, fixed argv.
- Packaged scenarios drive the real UI over Playwright's Electron driver:
  launch, approval, cancellation, sequential runs, unknown-outcome
  reconciliation, stale base, backend restart, and a two-window approval race.
- The runtime is the clearly labelled deterministic **test-only** sidecar under
  `resources/test-resources/test-runtime/`. It is never selected by default.

---

## 2. Test commands and results

All commands were run under Node `22.24.0` / npm `10.9.9` in
`apps/ade`, through the pinned toolchain.

| Command | Result |
|---|---|
| `npm run check:prereqs` | PASS — Node 22.24.0, npm 10.9.9, Electron 45.4.1, Theia 1.77.1, TypeScript 5.9.3 |
| `tsc -p packages/ade-shell/tsconfig.json --noEmit` | PASS |
| `npm run test:unit` (compile + `node --test`) | **34/34 tests pass** |
| `npm run build:electron:prod` | PASS — browser/node/electron targets, 0 errors |
| `npm run package:win` | PASS — unsigned unpacked app |
| `npm run verify:unsigned` | PASS — Authenticode `NotSigned`, signer `null` |
| `npm run verify:no-gate-hacks` | PASS — no findings; four native addons are real PE files |
| `npm run metrics:package` | PASS — see §3 |
| `npm run test:packaged` | **8/8 scenarios, 92/92 checks pass** (final rerun after adding token/same-port checks) |

Unit/integration coverage includes:

- contract-version/event/command/RPC-method parity against
  `packages/contracts/schemas/v2/index.json`;
- sequential runs and terminal immutability;
- duplicate/out-of-order seq handling;
- approval binding, denial, and exact-hash rejection;
- wrong-hash rejection (`APPROVAL_MISMATCH`) with the proposal still pending;
- cancellation while an approval is pending → one terminal event; late decide
  rejected as `RUN_TERMINAL`;
- missing sidecar fails closed; non-task-start commands without a `runId` are
  rejected locally;
- late run/tool/stream events cannot reopen a terminal run or create approval;
- lifecycle serialization (one host/sidecar per backend) and initialize identity
  validation (project/task/branch);
- task-scoped unresolved outcome surviving cancellation and later runs;
- stale-base no-side-effect state;
- ephemeral stream text and clearing on durable completion;
- foreign-task seq consumption without display;
- JSON-RPC split/multiple/CRLF/malformed/oversized/EOF framing;
- sidecar spawn / initialize / subscribe / start / approve / execute / cancel /
  unknown→reconcile / stale / kill-and-restart integration tests against the
  test runtime;
- ReviewService test artifacts, 256 KiB UTF-8-bounded truncation, filesystem
  fallback vs. unavailable.

### 2.1 Final packaged evidence

`apps/ade/evidence/packaged-smoke.json` and the screenshots
`packaged-*.png` are the records. The combined run reports:

| Scenario | Checks |
|---|---|
| launch | 11 |
| approval | 16 |
| cancel | 7 |
| sequential | 10 |
| unknown | 16 |
| stale | 8 |
| restart | 13 |
| race | 11 |
| **total** | **92** |

Notable assertions: approval card shows the full proposal/base hashes; the
approval→execute path writes once; stale base leaves external bytes untouched;
unknown outcome blocks, shows hashes/pre-image, reconciles as a user decision,
unblocks, and completes; backend restart keeps the same port, changes backend
PID, continues seq, replays history, emits `runtime.restarted` and fails the
interrupted run instead of resuming it; two windows produce exactly one winning
approval and one typed `TOOL_NOT_APPROVED` loser with one mutation on disk.
Renderer console errors also fail a scenario. The restart scenario allowlists
only Theia's own reconnect/duplicate-channel messages caused by the deliberate
backend kill; it does not allow an application error.

---

## 3. Package artifact

Measured from `apps/ade` (this host):

| Item | Value |
|---|---|
| Executable | `dist-release2/win-unpacked/Violette ADE.exe`, **249,978,368 B** |
| Executable SHA-256 (final run) | `10b71d6f48f31e260febe9f4bf4e97367de5d50eb3a8976926ac7593217c0a37` |
| Authenticode | `NotSigned`, signer `null` |
| `app.asar` | **194,215,606 B** |
| Unpacked package | **584,509,783 B**, 299 files |
| Native addons present | `drivelist`, `native-keymap`, `keytar`, `node-pty` |

The file count and size are this build only. **No byte-for-byte reproducibility
is claimed.**

### 3.1 Native provenance caveat

This host has no Visual Studio, Windows SDK, or admin rights.
`prepare:native` was **not** run. The package was produced with the real
Electron-45 PE addons already compiled by the accepted desktop gate and copied
into this app's `node_modules` as build cache. The standard native toolchain
path for `apps/ade` remains an open CI item; the app itself contains no shim or
fallback. See `apps/ade/README.md`.

---

## 4. Frozen conformance coverage

A5 is a shell, not a runtime `ConformanceTarget`. It supplies no Conformance
system, does not implement Canon, Compile, provider, tool mutation, or transport
state machines, and therefore **does not run `packages/conformance` against
itself**.

What A5 does verify:

- the copied wire projection matches the frozen manifest and version source
  (`contract-parity.test.ts`, 3 tests);
- the event/command catalogs and RPC method set are not widened;
- the shell never writes a durable event or assigns a seq (source review and
  unit tests);
- the real frozen RPC boundary is exercised end-to-end through a real child
  process (test runtime), including subscribe/replay/restart and typed errors.

**Not claimed:** any frozen conformance scenario is covered by this shell. The
A1–A4 implementations still must run the frozen suite, and A6 must perform the
walking-skeleton attestation.

---

## 5. Integration exports and expected composition

### 5.1 A3 — runtime client SDK

Exports in `packages/ade-shell/src/node/runtime/client-sdk-adapter.ts`:

```ts
interface RuntimeClientSdk {
  sidecarPath: string;
  pid: number | null;
  exited: boolean;
  initialize(): Promise<RuntimeInitializeResult>;
  command(envelope: CommandEnvelope): Promise<unknown>;
  subscribe(afterSeq: number, handlers: SubscriptionHandlers): Promise<RuntimeSubscription>;
  shutdown(): Promise<void>;
  kill(reason: string): void;
  onExit(listener): () => void;
  stderrTail(): string[];
}
function createRuntimeClientSdk(options): RuntimeClientSdk;
function createSidecarLaunchSpec(options, baseEnv?): SidecarLaunchSpec;
```

**Composition rule:** replace only the body of `createRuntimeClientSdk` with
A3's `@violette/client-sdk`; keep the interface and every call site. The host
(`node/runtime/host.ts`) is the only consumer.

### 5.2 Sidecar process contract

- Executable: `process.execPath` (`electron.exe` in the packaged app), args
  `[sidecar.js, "--dir", root, "--project", slug, "--task", task, "--branch", branch]`.
- Env: inherited, `ELECTRON_RUN_AS_NODE=1` when launched from Electron,
  `VIOLETTE_PARENT_PID=<backend pid>`.
- stdio: pipes, `shell: false`, `windowsHide: true`.
- On parent death the sidecar must exit and release its Canon lease. The test
  runtime watches `VIOLETTE_PARENT_PID`; A3 must do the same (a stale lease must
  not block the restarted backend forever).
- `initialize` must return `contractVersion: "2.0.0"`,
  `protocolVersion: "2.0"`, `sessionId`, `projectId`, `taskId`, `branchId`,
  `headSeq`, `runState`, `methods`.
- Durable events are delivered as `violette/event` notifications with
  `{ subscriptionId, event }`, from `afterSeq`, ascending/contiguous.
- The sidecar must not reuse `seq` after restart; the shell does not allocate it.

### 5.3 A4 — ReviewService

`packages/ade-shell/src/node/review-service.ts` defines:

```ts
interface ReviewSource {
  kind: "runtime-host" | "test-runtime" | "filesystem" | "unavailable";
  load(request: { projectRoot; tool: ToolView }): Promise<ReviewDocument | null>;
}
```

At integration, provide a `RuntimeHostReviewSource` loader backed by A4's
pre-image/diff blob access. The `ReviewDocument` must contain exact before/after
text (≤256 KiB per side), hashes, byte counts, and a source label. The shell
does not read Canon or a blob store itself.

### 5.4 A1 — execute ownership

The shell issues `command.tool.execute` after a successful
`command.tool.decide(approve)`. Confirm with A1/A3 that the runtime does not also
auto-execute; duplicate execute would surface as `TOOL_ALREADY_FINISHED`.

---

## 6. Accepted non-claims

- No real A1–A4 runtime is composed; every packaged result is about the shell
  plus the **test-only** runtime.
- No real provider, Canon, blob store, Compile, or tool mutator is exercised.
- No power-loss durability. "Committed in the running system" is used exactly;
  Windows directory durability is `unsupported_platform`.
- No signing, notarization, auto-update, installer, or uninstaller.
- No native standard-toolchain build on this host; no byte-reproducible package.
- No performance, retention, or large-branch measurement.
- No physical multi-connection stdio; one sidecar pipe per backend.
- No multi-project or multi-task UI; one task per project.
- No Browser preview, MCP, vector DB, remote development, multi-agent
  orchestration, or agent bash.
- Review diffs are unavailable from a real runtime until A4 supplies the source.
- Ephemeral stream frames are supported by the adapter but their official RPC
  delivery shape is not frozen (§7).
- The shell's projection in `common/contracts.ts` is a compiled copy, not the
  normative package; parity tests guard version/catalogs, not every payload
  field.
- The packaged tests restore a pre-seeded project through
  `VIOLETTE_STATE_DIR`; they do not automate the native OS folder-picker dialog.

---

## 7. CONTRACT_ISSUE items

No frozen file was changed.

### CI-1 — Ephemeral stream frames have no defined RPC delivery method

- **Contract:** `events.ts` defines `StreamFrame` (`provider.delta`,
  `provider.tool_call`, `tool.progress`, `durable: false`, no durable seq).
  `TRANS-8` says they are ephemeral and never replayed. §16/RPC-7 define
  `violette/event` only for durable subscriptions; no method or params shape is
  specified for stream frames.
- **Reproduction:** start a conforming sidecar, subscribe, then send
  `{"jsonrpc":"2.0","method":"violette/event","params":{"subscriptionId":"…",
  "event":{"durable":false,"type":"provider.delta",…}}}`. A5 treats it as a
  stream frame; the reference server never emits this shape. Without it, the UI
  can only render the durable `provider.message_completed`, not live deltas.
- **A5 behavior:** the adapter accepts a `durable:false` frame in
  `violette/event`; the test runtime emits frames that way. The UI also works
  without any stream frames.
- **Needed:** A3/A6 ratify a delivery shape (this notification interpretation or
  an SDK callback), or record the absence of live streaming as an accepted
  limitation.

### CI-2 — No read path for pre-image/proposal/blob evidence

- **Contract:** `tool.started.preImageRef`, `tool.finished.result.ref`, and
  `tool.outcome_unknown.evidence.preImageRef` carry opaque references.
  No frozen RPC method reads a blob, a proposal body, or a pre-image. The shell
  is not supposed to read Canon (and does not).
- **Reproduction:** complete a `write`; the durable `tool.finished` gives
  `preImageRef` and `result.ref`, but there is no method to fetch the bytes. The
  approval request also carries only `summary`, not the proposal body, so the UI
  reconstructs context from `tool.proposed` and cannot show content.
- **A5 behavior:** `ReviewService` is a host-local port. The test runtime writes
  review artifacts; a real runtime currently reports review data unavailable.
- **Needed:** A4 supplies a local review source (pre-image/post-image/diff) or
  the contract gains an explicit read surface in a later version. This is
  required for "show before/after diff from ReviewService data" on a real
  runtime.

### CI-3 — Execute ownership after approval is not assigned

- **Contract:** `command.tool.decide` and `command.tool.execute` are separate
  commands; §6/§14 describe approval→approval→execution but do not state whether
  the runtime auto-executes after a user approval or the host must issue
  `tool.execute`.
- **A5 behavior:** the backend issues `tool.execute` after a successful approve.
  A two-window race produces one winner; the loser receives
  `TOOL_NOT_APPROVED` before execute.
- **Needed:** confirm with A1/A3. If the runtime auto-executes, remove the A5
  execute call; otherwise this document is the required behavior.

### CI-4 — `command.task.start` result shape is unspecified

Not blocking: the shell treats the result as opaque and relies on durable
events. A typed result would simplify error surfacing but is not required.

---

## 8. Exact integration risks for the coordinator

1. **A3 SDK mismatch.** Only `client-sdk-adapter.ts` may change. If A3's SDK has
   a different session/subscription model, `host.ts` and the reconnect path must
   be adapted; the frozen RPC remains the boundary.
2. **Sidecar path and argv.** The production package expects
   `resources/runtime/violette-runtime.js`; A3 must ship it there or set
   `VIOLETTE_RUNTIME_SIDECAR`. The app fails closed otherwise.
3. **Parent death / stale lease.** A restarted backend spawns a new sole writer.
   If the old sidecar outlives the backend, the new writer can hit
   `CANON_LOCKED` and the UI stays `restarting`. The test runtime's
   `VIOLETTE_PARENT_PID` watchdog is the requirement A3 must meet.
4. **Duplicate execute.** See CI-3. A runtime that also executes after approval
   will produce `TOOL_ALREADY_FINISHED` in the UI.
5. **Review data.** Without A4's source, real-runtime diff opens report
   "unavailable". The approval/unknown surfaces do not depend on it.
6. **Streaming.** Without a ratified stream-frame path, live deltas are absent;
   durable assistant messages still render. Do not claim token streaming.
7. **`runtime.restarted` vs recovery events.** The shell accepts runtime-scoped
   events and blocks/run failures from replay in seq order. A3/A1 must deliver
   `runtime.restarted` as the first new non-control event and keep seq
   contiguous; reordering appears as out-of-order buffering or a visible gap.
8. **Branch-global seq, one task.** A window consumes foreign task rows to keep
   seq contiguous but does not display them. With the product's one task this is
   inert; multi-task windows need a branch-scoped store or an explicit per-task
   seq design.
9. **Memory growth.** The backend retains the full branch in memory for replay;
   no retention or backpressure policy is implemented in A5. A6's retention
   work must define the boundary; the UI already resubscribes on `BACKPRESSURE`.
10. **Approval reconstruction.** `tool.approval_requested` lacks target path and
    base hash; the UI uses the preceding `tool.proposed`. A3 must replay both
    or a late window cannot display a complete approval binding.
11. **Native CI.** The standard toolchain path is unproven for `apps/ade`.
    Run `check:prereqs`, `prepare:native`, package, `verify:unsigned`,
    `verify:no-gate-hacks`, and `test:packaged` on a standard Windows image.
12. **Theia upgrade.** Deep imports and protected Electron lifecycle methods are
    isolated but not semver-stable. Re-check `startBackend`, `getForkOptions`,
    `createWindowUri`, token handling, RPC providers, and DiffUris on upgrade.
13. **Electron token mode.** Packaged evidence observes
    `electron-security-token`; the browser token-refresh adapter is not
    exercised by the packaged tests.
14. **Test-runtime temptation.** Do not promote
    `test-runtime/violette-test-runtime.cjs` to the production slot. It is not a
    Canon/provider implementation and would falsify every packaged claim.

---

## 9. Theia internal-API risks (isolated adapters)

| API | Risk |
|---|---|
| `@theia/core/lib/electron-main/electron-main-application` subclass + protected `startBackend`, `getForkOptions`, `createWindowUri`, `globals`, `processArgv` | Changes in a Theia patch break same-port supervision. |
| `electronMain` extension point / `rebind(ElectronMainApplication)` | Ordering and container availability are Theia internals. |
| `RemoteConnectionProvider` / `WebSocketConnectionSource` / `RpcConnectionHandler` | Reconnect and close semantics are version-specific; `reloadOnReconnect: false` is required for the no-reload guarantee. |
| Browser connection-token rotation vs. Electron main-process token | The adapter is a no-op in Electron and a cache-busting GET in a browser; a future Theia can change either path. |
| `FileDialogService`, `DiffUris`, `InMemoryResources`, `TerminalService`, `ReactWidget` | Deep imports; diff URI and in-memory resource schemes are not a public API guarantee. |
| `InMemoryResources` with a custom `violette-review` scheme | Works in 1.77.1; an upgrade may restrict arbitrary schemes. |

---

## 10. Files changed

Only `apps/ade/**` and this report. No contract, conformance, schema, spike,
vendor, or root workspace file was modified.
