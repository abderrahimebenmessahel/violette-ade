# Violette ADE Release Notes — Agent Command Execution 0.5.0

## Release identity

| Field | Value |
|---|---|
| Release name | **Agent Command Execution 0.5.0** |
| Release tag | `v0.5.0` |
| Repository | `abderrahimebenmessahel/violette-ade` |
| Branch verified by CI | `integration/command-v2.1` |
| **Exact CI-tested commit** | `1208608a114aa6a8fa7eeedca82ddcc9d6a327f5` |
| Workflow | **Walking skeleton verification** |
| **Workflow run** | [52761484851](https://github.com/abderrahimebenmessahel/violette-ade/actions/runs/52761484851), attempt **1**, event `workflow_dispatch` (`strict=true`, `run_packaged=true`) |
| Run conclusion | **success** (both jobs) |
| Job 1 | Workspace verification — success (`163303080207`): **191 PASS, 0 FAIL, 60 NOT_RUN (0 blocking), 40 NOT_APPLICABLE**; real integration step `68 pass, 0 fail, 9 not-run (0 blocking)`; real command integration step `22 pass, 0 fail` (`INT-CMD-01..18` 18 real + 4 static); command case gate `18/18` integration + `6/6` E2E; command checklist **16 covered / 0 deferred** CMD-V items; frozen suites `71/71 + 30/30`; `conformance-2.1` `22/22`; wire-neutrality `120` frozen files unchanged |
| Job 2 | Packaged Windows E2E (final integrated app) — success (`163310376749`): packaged E2E/security **25 PASS, 0 FAIL, 1 NOT_RUN**; packaged command E2E **10 PASS** (`E2E-CMD-01..06` 6 real + 4 static); packaged multi-task E2E **8 PASS** (`E2E-MT-01..04` 4 real + 4 static); packaged preview E2E **9 PASS** (`E2E-PV-01..05` 5 real + 4 static); packaged preview integration **26 PASS** (`PV-SEC-01..10`, `PV-FUN-01..10`, `PV-WN-01..02` 22 real + 4 static); packaged smoke **172/172** across 14 scenarios; artifact profile PASS |
| Host toolchain | Windows runner, Node `22.24.0`, npm `10.9.9`, MSVC `14.44.35207`, Windows SDK `10.0.26100.0`, Electron `45.4.1`; native addons compiled from source with prebuilt/gate variables empty |
| Integration merge on `main` | `d1ee0be74c7b7fa07fe0a8171d9b237d79ce11d5` (`--no-ff`, history preserved; tree `f4b93985bc2b1d5954b10a2b24a91e17c1d3855d` equals the CI-tested commit tree) |
| Release-notes commit | Documentation-only commit on `main` immediately after the integration merge (this file) |
| Previous stable tag | `walking-skeleton-v0.4.0` at `2916cf6628e36d53de3e7986f796c0a7ec57e4ce` |

This release integrates `integration/command-v2.1` into `main` with merge history
preserved. The product source tree is the tree at the CI-tested commit
`1208608a114aa6a8fa7eeedca82ddcc9d6a327f5`; the merge commit tree is identical to
it, and the only change after it is this release-notes file (documentation-only).

Contracts remain frozen at **2.1.0** (tag `contracts-v2.1.0` at
`6f158efe9eb4a75e58b2136854c3e585f7790ccc`; RPC protocol `2.0`, Canon framing
`2.0.0`). Contract 2.1.0 is run-scoped: `initialize` negotiates `2.1.0` and every
run-scoped row carries the run's version; 2.0.0 sessions and historical 2.0.0
runs keep the 2.0.0 behavior unchanged. Both CI jobs ran the wire-neutrality gate
and passed (**120 frozen files byte-identical**).

Non-blocking `NOT_RUN` entries:

- **Workspace verification job (60):** packaged-only E2E cases (`E2E-01..09`,
  `E2E-AUTO-01..05`, `E2E-AUTO-ARTIFACT`, `E2E-MT-01..04`, `E2E-PV-01..05`,
  `E2E-CMD-01..06`, `E2E-PACKAGED-APP`), the workspace-job artifact profile
  (`SEC-PROFILE:artifact`; no packaged app in that job), baseline command
  integration entries (`BASE:INT-CMD-01..18`; command requires the real
  composition), Electron-dependent preview cases (`PV-SEC-01..06`,
  `PV-FUN-01..03`; exercised with the packaged job's real Electron 45 probes),
  and `SEC-REAL-PROVIDER-SMOKE`.
- **Packaged job (1):** `SEC-REAL-PROVIDER-SMOKE` — no external-provider
  credentials were supplied; deterministic local mock provider only.

## Agent command execution 0.5.0 capabilities

### Command tool: fixed shell, exact argv, confinement and outcomes

- **Fixed shell + exact argv recipe.** Windows: fixed `cmd.exe /d /s /c`
  resolved from `%SystemRoot%\System32\cmd.exe`, `shell: false`,
  `windowsHide: true`, `windowsVerbatimArguments: true`, one pure
  `buildWindowsCmdArgv(command)` producing the single `/d /s /c "<command>"`
  operand (fail closed if the path cannot be passed verbatim). POSIX: fixed
  `/bin/sh -c` with argv `["/bin/sh", "-c", command]`, `detached: true`,
  `shell: false`. No profile/rc/AutoRun/login shell; command bytes are never
  rewritten or trimmed; the approval-card shown string equals the executed
  operand.
- **Environment allowlist.** Exact allowlist only, matched case-insensitively on
  Windows: `PATH`, `PATHEXT`, `SystemRoot`, `WINDIR`, `SystemDrive`, `ComSpec`,
  `USERPROFILE`, `USERNAME`, `USERDOMAIN`, `APPDATA`, `LOCALAPPDATA`, `TEMP`,
  `TMP` (POSIX: `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `LC_CTYPE`,
  `TZ`, `TMPDIR`). No runtime/provider/automation secrets in the child
  environment; no per-command env injection; stdin closed; no TTY/PTY. (See the
  recorded low note about `cmd.exe`-synthesized standard variables.)
- **cwd confinement preflight.** `cwd` is a normalized task-relative path that
  must resolve (real path) inside the task worktree and be a directory before
  spawn; pre-spawn rejections (`PATH_ESCAPE`, `PATH_CHANGED`, `INVALID_PARAMS`,
  `TARGET_NOT_FILE`) are `tool.failed` stage `preflight`,
  `sideEffectPossible: false`, with no `tool.started` and no spawn.
- **Timeout and process-tree kill.** `timeoutMs` is an integer
  `1,000..600,000` (default `120,000`). On timeout the whole process tree is
  killed with a bounded kill grace (**≤ 5 s**) and reaped: `tool.failed`
  `COMMAND_TIMEOUT`, stage `post_start`, `sideEffectPossible: true`,
  `termination: "timed_out"`, `exitCode: null`. Windows tree kill uses the
  ADR-authorized `taskkill /T /F` fallback with a Job Object seam.
- **Any exit is a finished result.** Any normal shell exit — including a
  non-zero exit code — is `tool.finished` (`verification:
  "process_exit_observed"`, status succeeded) with `exitCode`, `durationMs`,
  `termination: "exited"`, `timeout: false`. Non-zero is never `tool.failed`
  and never an unknown outcome; the run loop continues. Timeout, cancel and
  spawn failure after `tool.started` are known `tool.failed` outcomes
  (`COMMAND_TIMEOUT`, `COMMAND_CANCELLED`, `COMMAND_SPAWN_FAILED`).
- **Output caps and redaction.** Raw stdout/stderr are stored exactly in
  task-local content-addressed blobs, prefix capped at **1 MiB per stream**
  (`totalBytes`/`truncated` recorded; up to 2 MiB per command); raw blobs are
  unredacted by design. Ephemeral `tool.progress` stream frames are redacted,
  **2 KiB per frame**, **64 KiB aggregate** per command. The provider-bound
  projection is redacted and capped at **4 KiB** (ephemeral; only hashes, byte
  counts, truncation and redaction kinds are durable in
  `tool.result_projected`). UI excerpts are bounded and redacted ≤ 8 KiB per
  stream. No raw command text or output is written to Canon.
- **Approval card from the verified proposal blob.** Command proposals are
  always `awaiting_approval`; policy approval is forbidden for `command`. The
  approval card renders the exact command (plus cwd, timeout, shell and risk
  notice) from the locally verified proposal blob bound to the task/tool/hash —
  never from the content-free `tool.approval_requested.summary`. Approval is a
  durable `command.tool.decide` (`approvedBy: "user"`) followed by the separate
  `command.tool.execute`; denial is terminal with no spawn and no retry.
- **`outcome_unknown` and user-only reconciliation.** A kill failure
  (`tool.outcome_unknown(reason: "kill_failed")`) or a sidecar crash after
  `tool.started` (`crash_after_started`, null file-hash evidence) blocks the run,
  records a task-scoped unresolved outcome and is never auto-retried. Only the
  user can reconcile it (`applied` / `not_applied`, `mode: "user_decision"`,
  hash evidence explicitly not applicable); the unresolved state survives
  restarts and a terminal run, blocking task mutations and new runs until
  reconciled.
- **Transcript and live progress.** The multi-task UI groups command events into
  a transcript card with status label (`Exited <code>`, `Timed out`,
  `Cancelled (COMMAND_CANCELLED)`, …), exit code, duration, termination and
  badges (`timed_out`, `cancelled`, `outcome_unknown`, `truncated`, `redacted`,
  `projection_truncated`), redacted excerpts, ephemeral live stdout/stderr while
  executing (cleared on terminal), and the reconciliation panel.
- **Batches.** Multi-call provider batches execute commands strictly serially
  with separate approvals; a denial prevents later calls; each command sees the
  previous command's effects.

### Contract 2.1.0 — run-scoped versioning, 2.0.0 unchanged

- **Negotiation:** `violette/initialize` accepts `2.0.0` or `2.1.0` (omitted →
  `2.0.0`; unknown → `SCHEMA_VERSION_UNSUPPORTED`). The client requests `2.1.0`
  by default and falls back once to `2.0.0` for legacy sidecars. RPC protocol
  `2.0` and Canon framing `2.0.0` are unchanged.
- **Run-scoped envelope versioning:** `command.task.start` at 2.1.0 creates the
  run at 2.1.0; every run-scoped event/stream frame is stamped with that run's
  version; an envelope version mismatching an existing run is rejected with
  `SCHEMA_VERSION_UNSUPPORTED` before dispatch. 2.0.0 runs reject `command`
  (`TOOL_NOT_ALLOWED`) and stay exactly as before; historical 2.0.0 rows stay
  command-free in a 2.1.0 session.
- **Wire neutrality:** no new event or command type and no new RPC method; only
  additive 2.1.0 payload metadata (command result summary, `tool.progress`
  attribution fields, `process_exit_observed`/`kill_failed`, new
  `COMMAND_*` error codes). The wire-neutrality baseline of **120 frozen files**
  is byte-identical.
- **Conformance:** new `packages/conformance-2.1` suite (**22 tests**) covers the
  2.1.0 contract and CMD-V01..V16 schema behavior; frozen 2.0.0 suites
  (`71 + 30`), the 153-row traceability matrix and count gates remain unchanged;
  the additive command checklist covers all 16 CMD-V items in CI.

### Verification evidence

- **Integration:** `INT-CMD-01..INT-CMD-18` **18/18 PASS** (real A1–A4
  composition, real `@violette/command-exec`, real sidecar stdio) and
  `E2E-CMD-01..E2E-CMD-06` **6/6 PASS** (designated E2E build + normal package)
  in CI run `52761484851`.
- **Existing gates unchanged:** INT-01..16 (16/16), MT-01..17 (17/17),
  PV-SEC/PV-FUN/PV-WN (22/22), real conformance 46/46, frozen suites 71/71 +
  30/30, `conformance-2.1` 22/22, packaged E2E-01..09, E2E-AUTO-01..05,
  E2E-MT-01..04, E2E-PV-01..05, preview integration 22/22, packaged smoke
  172/172 and the security profiles (runtime-production, shell-production,
  command-production, artifact, secret hygiene) all pass.
- **Package suites:** command-exec 64 pass (+3 POSIX-only skips), runtime-core
  71, execution 65 (+3 skips), runtime-host 39 (+1 skip), client-sdk 11,
  skeleton-composition 39 (+1 skip); `apps/ade` test:unit 249/249; root unit
  59/59.

## Recorded low contract/implementation notes (unchanged from C1/C4/C5)

1. **C4 — frozen `CommandPayloads["command.tool.propose"].arguments` TypeScript
   typing gap (low).** The frozen contracts declare
   `ToolProposePayload.arguments: ToolArguments` (and
   `CommandPayloads["command.tool.propose"].arguments: ToolArguments`) while the
   frozen v2.1 schema accepts normalized command arguments. A typed
   `command.tool.propose` envelope with `toolName: "command"` therefore needs a
   local cast in TypeScript even though the wire schema accepts it. Runtime and
   schema behavior are unaffected; the shell keeps the wire payload typed via
   its local projection. Left for the contract owners.
2. **C1/C5 — Windows `cmd.exe` synthesizes standard environment variables beyond
   the literal allowlist (low, documentation wording).** With only the exact
   contract allowlist passed to the fixed Windows shell, `cmd.exe /d /s /c`
   synthesizes `HOMEDRIVE`, `HOMEPATH`, `LOGONSERVER` and `PROMPT` (and fills
   `COMSPEC`, `USERDOMAIN`, `USERNAME`). The contract wording "child sees only
   allowlisted variables" is therefore not literally achievable on Windows
   through the fixed shell; `INT-CMD-12` documents and allows exactly those four
   platform-injected, non-secret standard variables and still asserts every
   sentinel secret/proxy/automation/provider/Node/npm/SSH/GPG variable and value
   is absent and every other key is allowlisted. No frozen file was modified.
3. **C1 — Windows tree kill uses the ADR-authorized `taskkill /T /F` fallback
   with a Job Object seam (low).** Process-tree termination on Windows uses the
   ADR-authorized `taskkill /T /F` fallback behind the Job Object seam, with the
   ≤ 5 s kill grace and reaped-tree verification.

## Integration glue and verification-harness corrections (no assertion weakened)

- **Multi-task live progress seam:** `TaskSupervisor` dropped ephemeral task
  stream frames; it now forwards `provider.delta`/`tool.progress` frames to
  subscribed sessions so the multi-task transcript receives live command
  progress (E2E-CMD-02 failed without it).
- **E2E runtime info seam:** the E2E control surface now reports the focused
  task's live runtime host info in multi-task mode (the legacy single-task host
  is null there), so E2E-CMD-01 observes the negotiated 2.1.0 contract and
  `command` tool surface.
- **Non-blocking command execution seam:** tool decisions/executions are
  admitted under the supervisor/server serialization queues but awaited outside
  them, so a long-running command no longer blocks `cancelRun`, `listTasks` or
  other task commands (E2E-CMD-04/05 failed or timed out before this).
- **Provider-bound projection alignment (E2E-CMD-02):** the progress/redaction
  command is now driven through the E2E-only deterministic provider's progress
  marker (provider-originated), so the runtime emits the provider-bound
  `tool.result_projected` row the test asserts, matching the frozen reference
  semantics (projection is emitted only for results fed back to the provider).
- **Async transcript/canon waits:** E2E-CMD-01/02 wait for the asynchronously
  loaded excerpt/badges and the durable projection row before reading Canon; the
  E2E transcript hook maps the reconciliation panel's `pending` attribute to a
  null resolved state (E2E-CMD-05).
- **Windows path length (E2E-CMD-06):** per-case verifier temp dirs use a short
  12-hex random suffix instead of a full UUID so deep CI artifact paths stay
  below git-for-Windows' `$GIT_DIR` length limit; E2E-CMD-06 reproduced the
  failure locally at a CI-shaped path and passes after the fix.
- **Flaky E2E-provider test:** waits for the projected `awaiting_approval` state
  after the durable `tool.proposed` row instead of asserting on the first tick.
- **Seam/lockfile/expectation fixes from integration:** regenerated root
  `package-lock.json` honestly with Node 22.24.0 / npm 10.9.9 and verified
  `npm ci`; `@violette/command-exec` builds declarations before typecheck so
  dependents resolve its `dist` types; real-sidecar and packaged smoke
  expectations aligned to the negotiated 2.1.0 contract and command tool
  surface.
- No product assertion, security check, artifact check, or acceptance criterion
  was relaxed to obtain green CI.

## CI package content hashes (from `packaged-artifact.json`)

Both artifacts are unsigned, built from source on the standard toolchain, with
no prebuilt fallback (`signed: false`, `builtFromSource: true`,
`prebuiltFallback: false`). `packaged-artifact.json` binds both to commit
`1208608a114aa6a8fa7eeedca82ddcc9d6a327f5` and ref
`refs/heads/integration/command-v2.1` in run `52761484851` (attempt 1).

| Item | Normal (`production`) | Designated E2E (`e2e`) |
|---|---|---|
| `Violette ADE.exe` SHA-256 | `8e454086b845cd598f4b4c54553665421fbb7577bd97b85b77fc8eec7abffcab` | `5a1687e4da81f6e49fb330ea58af617748d42cf0fe22109d1ccff5f2ccf99572` |
| Executable bytes | 249,978,368 | 249,978,368 |
| `resources/app.asar` SHA-256 | `f398b75a08b76e0e229b2008b585f2ea7f68f9395db76061d85021a6c559a122` | `a3a7d4660263fe29a1f1a701dd53bc62b0a515dbe7b83f2b4f219496bb1a6911` |
| `app.asar` bytes | 157,276,022 | 157,301,525 |
| `resources/runtime/manifest.json` SHA-256 | `28e25a7064c0923276f63cfcc808c7501f09faed7ccbd2d64bc5eda21417581f` | `055637474011664d576f076382a7cc2202ad66835e6350e18c3a47dc170d23bb` |
| Staged sidecar SHA-256 | `90a8a056f5f06b302a4f180fd1f50332a241702e90d726e5a6876becc49b6a51` | `90a8a056f5f06b302a4f180fd1f50332a241702e90d726e5a6876becc49b6a51` |
| Staged composition SHA-256 | `37cb90dd2f348805a6c2987273d7cfa6254a0cd1e428377dbed4abff75244e8f` | `2379239522e3315ea9eeb440f15476c68b05436c9208394bb189d8f496a57b84` |
| Variant | `production` | `e2e` |

The normal package requests contract 2.1.0 by default and ships the command
surface (`@violette/command-exec`, command tool catalog); the E2E-only
deterministic provider and `__violetteE2E` control surface exist only in the
designated E2E bundle.

Private workflow artifacts from run `52761484851`:

| Artifact | ID | Size |
|---|---|---|
| `violette-ade-normal-unsigned-package` | `18247321185` | 216,253,144 B |
| `violette-ade-e2e-unsigned-package` | `18247680485` | 216,260,309 B |
| `walking-skeleton-verification` (workspace evidence) | `18246442474` | 390,470 B |
| `packaged-e2e-evidence` | `18246467695` | 151,885 B |

### Verification totals recorded for this release

- **CI workspace job (`163303080207`, success):** 191 PASS, 0 FAIL, 60 NOT_RUN
  (0 blocking), 40 NOT_APPLICABLE. Typecheck/build of all 18 workspaces, frozen
  contract suites (71/71 + 30/30), A6 unit, MCP adapter, runtime provider/
  policy, sidecar secret-boundary/composition, runtime-host, wire-neutrality
  (120 frozen files), real integration (68 pass, 9 non-blocking Electron-probe
  NOT_RUN), real command integration (18/18), real conformance, security
  profiles, performance and traceability gates passed.
- **CI packaged job (`163310376749`, success):** standard MSVC `14.44.35207` /
  Windows SDK `10.0.26100.0`; prebuilt-fallback guard empty; native addons
  compiled from source; unsigned normal and designated E2E packages built from
  the same commit and hash-bound; packaged verification 25 PASS, 0 FAIL, 1
  non-blocking NOT_RUN; packaged command E2E 6/6 real PASS; packaged multi-task
  E2E 4/4 real PASS; packaged preview E2E 5/5 real PASS; packaged preview
  integration 22/22 real PASS; packaged smoke 172/172 checks across 14
  scenarios; artifact profile PASS for both packages.
- **Local gates at the integration tree (Node `22.24.0` / npm `10.9.9`):** root
  unit 59/59; frozen conformance 71/71 + 30/30; `conformance-2.1` 22/22;
  wire-neutrality PASS (120 frozen files); real conformance 46 real PASS
  (+3 baseline +2 static); real integration INT 16/16, MT 17/17, PV 22/22,
  INT-CMD 18/18; `apps/ade` test:unit 249/249; package suites (command-exec,
  runtime-core, execution, runtime-host, client-sdk, skeleton-composition) all
  PASS; packaged E2E-01..09 + E2E-AUTO-01..05 14/14, E2E-MT 4/4, E2E-PV 5/5,
  E2E-CMD 6/6 (also at a CI-shaped deep artifact path); packaged smoke
  172/172; security profiles runtime-production, shell-production,
  command-production, secret hygiene and artifact PASS.

## Accepted non-claims

This release does **not** claim any of the following:

- **No sandbox.** Commands run with full OS user privileges; cwd is bookkeeping,
  not a security boundary.
- **No resource quotas.** No CPU/memory/disk/fork quotas or cgroup/job-memory
  limits.
- **No TTY, stdin or background services.** stdin is closed; no PTY/terminal
  emulation; no service/daemon management.
- **No auto-retry.** Timeout/cancel/failure and unknown outcomes are never
  retried automatically; reconciliation is user-only.
- **Absolute paths inside the command string are not prevented.** The command
  string may use absolute paths, network, or reach outside the worktree.
- **Mixed-version subscriptions are unsupported.** One session/subscription uses
  the negotiated contract version; a run's rows are never a mix of versions.
- **Raw output blobs are retained without GC.** Raw stdout/stderr blobs are
  task-local, counted in the task disk metric, kept on archive and never
  auto-deleted (no GC in v0.5.0); task removal is the explicit destructive
  operation.
- **No user-facing terminal or Automation shell.** No shell surface was added to
  the Automation API or to agent tools; the command tool is the only
  command-execution surface and it requires explicit user approval.
- **No signing, installer, or auto-update.** Artifacts are unsigned unpacked
  Windows packages kept as CI artifacts.

## Evidence locations

- Private workflow run and artifacts:
  <https://github.com/abderrahimebenmessahel/violette-ade/actions/runs/52761484851>
- Packaged hashes: CI `packaged-artifact.json` (uploaded in
  `packaged-e2e-evidence`, artifact `18246467695`) and the table above
- Binding design and decisions:
  `docs/adr/ADR-0006-agent-command-execution.md`,
  `docs/integration/COMMAND_TOOL_INTERFACE.md`,
  `docs/decisions/COMMAND_DESIGN_ACCEPTANCE_2.md`
- Implementation and verification records:
  `docs/implementation/C1_COMMAND_EXECUTOR.md`,
  `docs/implementation/C2_RUNTIME_CORE_COMMAND.md`,
  `docs/implementation/C3_HOST_WIRING_COMMAND.md`,
  `docs/implementation/C4_COMMAND_UI.md`,
  `docs/implementation/C5_COMMAND_VERIFICATION.md`
- Earlier release notes and capabilities:
  `walking-skeleton-v0.4.0` at
  `2916cf6628e36d53de3e7986f796c0a7ec57e4ce` (Browser Preview 0.4.0);
  `walking-skeleton-v0.3.0` at
  `caa62dc2d77479b66778f32442a976a478d3c0cf` (Multi-Task 0.3.0);
  `walking-skeleton-v0.2.0` at
  `1d3293f5b37566ff18bd47fa4cd78ef95850b5d8` (Real Provider 0.2.0; live-provider
  smoke v2.1 evidence `apps/ade/evidence/LIVE_PROVIDER_SMOKE_V2_1.json` in that
  tree)
