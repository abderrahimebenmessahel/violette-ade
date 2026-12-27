# C1 — Command Executor (`@violette/command-exec`)

- **Track:** C1 — `task/cmd-executor`
- **Baseline:** `contracts-v2.1.0` (`6f158efe9eb4a75e58b2136854c3e585f7790ccc`)
- **Contract under implementation:** frozen contract `2.1.0` (RPC `2.0`,
  Canon `2.0.0`) — ADR-0006 §4, `COMMAND_TOOL_INTERFACE.md` §3/§4.
- **Owned paths:** `packages/command-exec/**`,
  `docs/implementation/C1_COMMAND_EXECUTOR.md`, plus the additive root
  `package-lock.json` workspace registration required for the new workspace.
- **Status:** implemented, tested under Node `22.24.0` and Electron embedded
  Node (`45.4.1` / Node `24.22.3`), committed clean on `task/cmd-executor`.
- **Contract issues:** none found; no frozen file was modified and no
  `CONTRACT_ISSUE` was needed.

---

## 1. What was built

`packages/command-exec` is a dependency-light host library compiled to plain
ESM JavaScript (`dist/`) with TypeScript declarations. It has no native
dependencies; its only runtime dependency is `@violette/contracts`.

| Module | Responsibility |
|---|---|
| `src/types.ts` | Port types from `COMMAND_TOOL_INTERFACE.md` §4 (`CommandEventScope`, `CommandBlobWriter`, `CommandProgressChunk`, `CommandExecutionRequest`, `CommandExecutorHooks`, `CommandExecutionOutcome`, `CommandExecutionStatus`, `CommandExecutorPort`), default-factory options, non-secret diagnostics, optional Windows Job Object adapter seam. |
| `src/shell.ts` | Pure `buildWindowsCmdArgv(command, systemRoot?)` returning exactly `[cmdPath, [cmdOperand]]`, `buildWindowsCmdOperand`, pure `buildPosixShArgv`, `CommandShellError`, shell availability/name helpers. |
| `src/env.ts` | Exact frozen Windows/POSIX allowlists and fresh child-environment builder (no `process.env` spread; Windows case-insensitive lookup with canonical output names). |
| `src/cwd.ts` | Defensive argument validation, preflight `cwd` realpath/confinement resolution (`INVALID_PARAMS`, `PATH_ESCAPE`, `TARGET_NOT_FILE`), and immediately-before-spawn revalidation with realpath + `dev:ino` identity checks (`PATH_CHANGED`/`PATH_ESCAPE`). |
| `src/redaction.ts` | Heuristic redaction table (private keys, provider/cloud/GitHub/Slack/HF tokens, bearer/basic, URL credentials, common secret assignments). |
| `src/progress.ts` | `CommandProgressEmitter`: incremental UTF-8 decoding with replacement, line-buffered CRLF-preserving chunks, redaction, 2 KiB frames, 64 KiB aggregate cap, per-channel `chunkSeq` from 0, best-effort callback. |
| `src/capture.ts` | Per-stream exact prefix capture (1 MiB cap), totalBytes counting, stream summary persistence and persistence-failure marking. |
| `src/kill.ts` | Process-tree termination: POSIX process-group `SIGTERM` → 1.5 s → `SIGKILL`; Windows Job Object adapter seam with `taskkill /PID <pid> /T /F` fallback (fallback recorded in diagnostics only); bounded grace. |
| `src/executor.ts` | Default factory and full outcome mapping, hooks, timeout/cancel precedence, spawn-failure handling, blob-persistence failure mapping. |
| `src/index.ts` | Public exports. |

Tests live in `test/{argv,env,cwd,progress,executor,electron-smoke}.test.ts` and
compile to `dist/test/**/*.test.js` (`node --test`).

---

## 2. Public exports

**Port types / options**

- `createCommandExecutor(options?: CommandExecutorOptions): CommandExecutorPort`
- `CommandExecutorPort`, `CommandExecutionRequest`, `CommandExecutorHooks`,
  `CommandExecutionOutcome`, `CommandExecutionStatus`, `CommandEventScope`,
  `CommandBlobWriter`, `CommandProgressChunk`, `CommandExecutorOptions`,
  `CommandDiagnostic`, `CommandDiagnosticSink`, `WindowsJobObjectHandle`,
  `WindowsJobObjectFactory`
- Re-exported contract types: `BlobResultRef`, `CommandResultSummary`,
  `CommandStreamSummary`, `NormalizedCommandToolArguments`, `VioletteError`

**Shell / argv**

- `buildWindowsCmdArgv(command, systemRoot?)`, `buildWindowsCmdOperand(command)`,
  `buildPosixShArgv(command)`, `CommandShellError`, `isShellAvailable`,
  `resolveSystemRootFromEnv`, `shellNameForPlatform`

**Environment**

- `COMMAND_ENV_ALLOWLIST_WINDOWS`, `COMMAND_ENV_ALLOWLIST_POSIX`,
  `allowlistForPlatform`, `buildChildEnvironment(platform, hostEnv)`

**Cwd / preflight helpers (for C3 `begin` composition)**

- `validateCommandExecutionArguments(input)`
- `resolveCommandWorkingDirectory({ worktreeRoot, cwd, platform? })`
- `preflightCommandExecution({ worktreeRoot, arguments, platform? })`
- `revalidateCommandWorkingDirectory(...)`
- `commandPathsEqual(left, right, platform)`

**Output / redaction / progress / kill**

- `redactCommandText(text)`, `PRIVATE_KEY_BEGIN`, `PRIVATE_KEY_END`
- `CommandProgressEmitter`, `splitUtf8Prefix`
- `CommandStreamCapture`, `persistStreamSummary`
- `killCommandTree(context)`, `cleanupPosixGroupAfterExit(pid)`,
  `COMMAND_POSIX_TERM_GRACE_MS`

---

## 3. Behavior against the frozen requirements

### Shell and argv

- **Windows:** resolves `%SystemRoot%\System32\cmd.exe` from the host
  environment (case-insensitive). `buildWindowsCmdArgv` returns exactly
  `[cmdPath, ["/d /s /c \"<command>\""]]` with **no escaping, trimming, or
  re-encoding**, and fails closed (`CommandShellError` →
  `COMMAND_SPAWN_FAILED`) when `SystemRoot` is missing/non-absolute, the
  resolved path contains whitespace/quote/control characters, or the shell
  file is unavailable. Spawn uses `shell:false`, `windowsHide:true`,
  `windowsVerbatimArguments:true`. There is no other Windows spawn path.
- **POSIX:** spawns `/bin/sh` with argv `["-c", command]`, `shell:false`,
  `detached:true` (new process group/session), no login/rc/profile shell.
- Golden tests assert exact argv/operand bytes for quotes, embedded quotes,
  `& | < > ^ %`, `%VAR%`, `!`, parentheses, trailing spaces, and `""`
  arguments; Windows integration fixtures run the special-character commands
  and compare observed stdout/stderr/exitCode to both literal expected results
  and an independent direct `/d /s /c` reference spawn.

### Environment allowlist

- Windows: `PATH`, `PATHEXT`, `SystemRoot`, `WINDIR`, `SystemDrive`,
  `ComSpec`, `USERPROFILE`, `USERNAME`, `USERDOMAIN`, `APPDATA`,
  `LOCALAPPDATA`, `TEMP`, `TMP`.
- POSIX: `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `LC_CTYPE`,
  `TZ`, `TMPDIR`.
- Matching is exact on POSIX and case-insensitive on Windows (canonical names
  emitted; exact host key wins over a case variant). The child env is built
  fresh from the allowlist; `process.env` is never spread. `stdin` is closed
  (`stdio: ["ignore", "pipe", "pipe"]`); no TTY/PTY.
- Real-process tests verify provider/automation/cloud secret values, proxy
  variables, `npm_config_*`, `SSH_AUTH_SOCK`, `GPG_AGENT_INFO`, `NODE_OPTIONS`,
  and Windows case variants are absent from the child environment while
  allowlisted values are preserved.

### cwd

- Preflight resolves `worktreeRoot` and `worktreeRoot + normalized cwd` with
  `realpath`, requires existing directories, and requires the resolved cwd to
  remain inside the resolved worktree root. Codes: escaping link/path →
  `PATH_ESCAPE`; file target → `TARGET_NOT_FILE`; missing directory/invalid
  args/root → `INVALID_PARAMS`.
- Argument validation rejects CR/LF/NUL/ESC, C0 controls except TAB, DEL, line
  separators, bidi/format controls, empty/>8,192 UTF-8 byte commands,
  non-normalized/escaping/control `cwd`, and non-integer/out-of-range
  `timeoutMs` with `INVALID_PARAMS` before any spawn; error messages never
  echo command text.
- Immediately before spawn, cwd is re-resolved and both real path and
  `dev:ino` identity are re-checked. A link swap to outside → `PATH_ESCAPE`; a
  same-path directory swap, disappearance, or non-directory → `PATH_CHANGED`;
  the outcome is `failed`, `stage:"pre_start"`, `sideEffectPossible:false`,
  `command:null`, with no spawn and no blob writes.
- Initial preflight failures return `stage:"preflight"`
  (`sideEffectPossible:false`, `command:null`, no blobs). **C3 must call
  `preflightCommandExecution` in `ToolGateway.begin`** so pre-spawn cwd
  rejection happens before `tool.started`; the executor's own re-check guards
  the remaining race window.

### Capture, caps, progress, redaction

- stdout/stderr are separate exact byte captures: prefix up to 1 MiB stored
  via `CommandBlobWriter.put`, `totalBytes` counts all bytes beyond the cap,
  `truncated` true iff bytes exceeded the prefix or persistence failed. Empty
  prefixes are persisted (including 0-byte streams), so `blob:null` means
  persistence failed; persistence failure always produces `INTERNAL_ERROR`
  (`post_start`, `sideEffectPossible:true`) and never success.
- `CommandProgressChunk` messages are redacted UTF-8, each ≤2 KiB, split at
  UTF-8 boundaries, line-buffered where possible with CRLF preserved; total
  emitted across both streams ≤64 KiB per command; `chunkSeq` starts at 0 per
  channel; `onProgress` failures are swallowed (best-effort). The executor
  emits chunks only and never constructs `StreamFrame`s.
- Redaction covers PEM private keys (complete/incomplete, plus cross-line
  suppression in progress), OpenAI/cloud (`AKIA`, Google `AIza`, HF), GitHub,
  Slack, bearer/basic auth, URL credentials, and common
  `api_key`/`token`/`secret`/`password` assignments. Raw blobs stay exact and
  unredacted by design.

### Termination, timeout, cancel, kill

- Wall-clock timeout starts at spawn (`spawnStartedAt`); the timer fires at
  `spawn + timeoutMs`. Termination/reap then runs under a bounded kill grace
  (`COMMAND_KILL_GRACE_MAX_MS = 5 s`), with the timeout path bounded by an
  absolute deadline of `spawn + timeoutMs + 5 s`. `durationMs` reports
  spawn → shell reaped including kill time.
- **POSIX:** signals the process group `-pid` with `SIGTERM`, waits up to 1.5 s
  for shell exit and group disappearance, then `SIGKILL` to the group and
  reaps until confirmed or grace expires. Normal shell exit triggers
  best-effort `SIGKILL` cleanup of remaining group members.
- **Windows:** uses the optional host-provided `windowsJobObjectFactory` when
  supplied (`closeAndKill()` closes a `KILL_ON_JOB_CLOSE` job handle); otherwise
  uses the ADR-authorized `taskkill /PID <shellPid> /T /F` fallback. The
  mechanism actually used (and any Job Object failure) is emitted only through
  the optional diagnostics sink. Taskkill kills the live tree on timeout/cancel
  and confirmation requires the shell exit within grace.
- First trigger wins: timeout vs cancel is decided by whichever condition
  started termination; cancel after natural exit-before-terminal keeps the
  exited outcome; a cancel aborting during `beforeKill` after timeout fired
  still reports `COMMAND_TIMEOUT`. Process exit observed before any kill signal
  is sent is reported as `exited`.
- `hooks.failKill` skips the kill and returns `outcome_unknown`
  (`kill_failed`) without persisting blobs or claiming termination. Hooks are
  test-only; a throwing hook rejects `execute()` (crash simulation) and does
  not fabricate an outcome.

### Outcome mapping

| Case | `status` | `error.code` | `stage` | `sideEffectPossible` | Summary |
|---|---|---|---|---|---|
| Normal exit (any code) | `finished` | `null` | `null` | `true` | `termination:"exited"`, `exitCode`, `signal`, `timeout:false` |
| Timeout reaped | `failed` | `COMMAND_TIMEOUT` | `post_start` | `true` | `termination:"timed_out"`, `timeout:true`, `exitCode:null` |
| Cancel reaped | `failed` | `COMMAND_CANCELLED` | `post_start` | `true` | `termination:"cancelled"`, `timeout:false`, `exitCode:null` |
| Spawn failure (after started) | `failed` | `COMMAND_SPAWN_FAILED` | `pre_start` | `false` | `termination:"spawn_failed"`, `exitCode:null`, empty stream summaries |
| Preflight rejection | `failed` | `INVALID_PARAMS`/`PATH_ESCAPE`/`TARGET_NOT_FILE` | `preflight` | `false` | `command:null`; no spawn, no blobs |
| Revalidation rejection before spawn | `failed` | `PATH_CHANGED`/`PATH_ESCAPE` | `pre_start` | `false` | `command:null`; no spawn, no blobs |
| Defensive cancel before spawn | `failed` | `COMMAND_CANCELLED` | `pre_start` | `false` | `termination:"cancelled"`, `durationMs:0`, empty streams persisted |
| Blob persistence failure | `failed` | `INTERNAL_ERROR` | `post_start` | `true` | known termination/exit metadata; failed stream `blob:null`, `truncated:true` |
| Kill failure | `outcome_unknown` | `null` | `null` | `true` | `command:null`, `outcomeUnknownReason:"kill_failed"`; no blobs |

- `exitCode` is non-null only when `termination === "exited"`; `timeout` is true
  iff `termination === "timed_out"`; `CommandResultSummary` carries metadata
  only (never command or output text). No code path retries a command.

---

## 4. Non-obvious decisions

1. **Windows Job Object default:** this package has no native dependency, so it
   cannot call `CreateJobObject`/`AssignProcessToJobObject` itself. The ADR
   fallback `taskkill /PID <pid> /T /F` is the default, and
   `windowsJobObjectFactory` is a tested seam for a host that can provide a real
   Job Object adapter. Fallback usage is recorded only in diagnostics.
2. **Timeout/grace accounting:** the command's timeout timer fires at
   `spawn + timeoutMs`; kill/reap grace is bounded by `spawn + timeoutMs +
   5000 ms` (absolute), so worst-case wall-clock is `timeoutMs + ≤5 s` and
   `durationMs` includes that grace. Commands that exit before timeout never
   pay grace.
3. **Empty stream prefixes:** persisted through `CommandBlobWriter.put` as
   0-byte blobs so `blob:null` strictly means persistence failure (contract
   comment). Spawn failures and pre-spawn cancels therefore also persist empty
   prefixes.
4. **`sideEffectPossible` value:** `true` whenever a process may have run
   (`finished`, timeout, cancel, post-start internal failure, kill failure);
   `false` only for preflight rejection, pre-spawn cancel, and spawn failure.
5. **Kill-failure error:** `outcome_unknown(kill_failed)` returns `error:null`,
   `command:null`, `stage:null`; the runtime owns `tool.outcome_unknown` and
   task-scoped unresolved state.
6. **Revalidation stage:** initial validation/cwd preflight in `execute` is
   `preflight`; a cwd change detected after the `afterStarted` boundary and
   immediately before spawn is `pre_start` (the gateway has already recorded
   `tool.started`). C3's `begin` preflight is the authoritative `preflight`
   gate.
7. **Windows child environment:** `cmd.exe`/Node on Windows injects standard
   non-secret OS variables (`HOMEDRIVE`, `HOMEPATH`, `LOGONSERVER`, `PROMPT`)
   that are absent from the inherited allowlist; the executor passes only the
   allowlist block and no host secret/proxy/agent variable leaks (asserted).
8. **`dev:ino` cwd identity:** revalidation compares both real path and
   filesystem identity so a same-path directory swap is `PATH_CHANGED`.
9. **Root `package-lock.json`:** additive 19-line workspace registration
   (`node_modules/@violette/command-exec` + `packages/command-exec`) generated
   by `npm install` under Node `22.24.0`/npm `10.9.9`.

---

## 5. Composition requirements for C3

- **Construction:** call `createCommandExecutor()` once at host composition
  (stateless, safe for concurrent commands). In production leave `hooks`,
  `hostEnv` override, `platform`, and `diagnostics` defaults unless a real
  logging sink is desired; install `windowsJobObjectFactory` only if the host
  provides a genuine Job Object adapter.
- **Inputs:** pass `worktreeRoot` as the trusted host-resolved task worktree
  path (never model input), `arguments` as the approved normalized
  `{ command, cwd, timeoutMs }`, the runtime's per-tool `AbortSignal`, and a
  task-local `CommandBlobWriter`. The blob writer must fsync before resolving
  and return `{ ref, hash, bytes }`; use only that task's blob store.
- **Progress:** wire `request.onProgress = chunk => progressSink.publish(chunk)`
  from the runtime `CommandProgressSink` supplied to `beginResult.run(signal,
  progressSink)`. Do not wrap chunks into `StreamFrame`s in the gateway; the
  runtime owns `tool.progress` frames/version stamping.
- **Preflight:** in `ToolGateway.begin`, call
  `preflightCommandExecution({ worktreeRoot, arguments })` before
  `tool.started`; on `{ ok:false }` return
  `{ status:"rejected", error, stage:"preflight", sideEffectPossible:false }`
  and emit no `tool.started`, no spawn, no blob writes.
- **Mapping:** map `CommandExecutionOutcome` exactly per §4.2/contract §6:
  `finished` (any exit code) → `tool.finished` with
  `verification:"process_exit_observed"` and non-null `command`; timeout/cancel
  → `tool.failed` with the executor error and summary; spawn failure → same,
  `stage:"pre_start"`, `sideEffectPossible:false`; blob/internal failure →
  `tool.failed(INTERNAL_ERROR)` `post_start` with summary if available;
  `outcome_unknown(kill_failed)` → `tool.outcome_unknown` with
  `reason:"kill_failed"` and null-hash command evidence. Never drop the
  `command` summary, never retry, and never write raw output or command text to
  Canon/events/logs.
- **Diagnostics:** optional sink receives only structured non-secret events
  (e.g. Windows fallback mechanism); never log raw stdout/stderr or command
  text.
- **Redaction:** progress chunks are already redacted; export
  `redactCommandText` is available if the host wants the same heuristic table
  for projections/excerpts. Raw blobs remain exact/unredacted and sensitive.

---

## 6. Test evidence

Toolchain: Node `v22.24.0`, npm `10.9.9`, Windows `10.0.26300 x64`.
Commands run from the worktree:

- `npm run typecheck -w @violette/command-exec` — **PASS**
- `npm test -w @violette/command-exec` (with
  `VIOLETTE_ELECTRON_BINARY=D:/Nova ADE/apps/ade/node_modules/electron/dist/electron.exe`)
  — **67 tests: 64 pass, 0 fail, 3 skipped** (skips are platform-guarded
  POSIX-only tests on this Windows host: POSIX env allowlist equality, POSIX
  natural signal exit, POSIX SIGTERM→SIGKILL escalation).

| Area | Coverage |
|---|---|
| Argv | Pure golden cases (quotes, `""`, `& \| < > ^ %`, `%VAR%`, `!`, parens, trailing spaces, crafted metacharacters); `SystemRoot` fail-closed cases; POSIX exact third argv element; 13 Windows real-command literal results + 3 crafted inputs compared against direct `/d /s /c` reference. |
| Environment | Exact allowlist constants; fresh-env builder unit tests; Windows case-variant/canonical/dedupe tests; POSIX exact matching; real-process secret/proxy/agent/NODE_OPTIONS exclusion on Windows (and POSIX test present). |
| cwd | Nested/root success with observed `process.cwd()`; missing/file/traversal/absolute/drive/UNC/control/non-normalized/root errors; inside vs escaping symlink/junction; escaping link swap (`PATH_ESCAPE`), same-path dir swap (`PATH_CHANGED`), removed cwd; preflight API tests; argument timeout/UTF-8/single-line/control/bidi boundaries; no command text in errors. |
| Capture/output | Happy path exact blobs/hashes/bytes; stderr separation; non-zero exit `finished`; CRLF exactness; stdin EOF; binary invalid UTF-8 replacement; 1.5 MiB per stream (1 MiB prefix, full `totalBytes`, `truncated`, 64 KiB progress aggregate, 2 KiB frames, per-channel seq); blob persistence failure (partial and total) mapping; empty-prefix persistence. |
| Redaction/progress | Secret-shape unit table; URL credentials; full/truncated PEM; benign text; line buffering; CRLF; long-line UTF-8 boundaries; split UTF-8 inputs; invalid bytes; aggregate cap; callback failure swallowed; real-process redaction with exact raw blobs. |
| Termination/hooks | Timeout kills shell + grandchild with duration bound; cancel kills tree; cancel after exit keeps exited outcome; cancel-vs-timeout precedence both ways; `failKill` outcome_unknown and cleanup; `afterStarted`/`afterExitBeforeTerminal` throw/reject crash simulation; pre-spawn abort paths; spawn failure (bad/missing SystemRoot); Windows fallback diagnostics + fake Job Object adapter success/failure fallback; POSIX signal/escalation tests present for POSIX hosts. |
| Runtime | Electron `45.4.1` embedded Node `24.22.3` smoke (`ELECTRON_RUN_AS_NODE=1`) imports the built package, executes `echo electron-smoke`, and verifies outcome and exact blob bytes. Node `22.24.0` is the suite runtime. |

---

## 7. Explicit non-claims and residuals

- Not a sandbox/container/privilege drop; `cwd` confinement is bookkeeping, not
  filesystem confinement. Commands run with the user's full OS privileges and
  may use absolute paths, network, or `cd` outside the worktree.
- No CPU/memory/disk/fork quotas; env filtering removes inherited runtime/
  provider/automation secrets placed in the child environment but does not
  hide user files, keychains, browser profiles, credential stores, or
  user-writable PATH entries.
- Default Windows tree kill is the `taskkill /T /F` fallback (no native Job
  Object bindings in this package). It kills the live tree on timeout/cancel;
  with the taskkill fallback, descendants that outlive a *normally exited*
  shell cannot be enumerated safely without a Job Object (a stale-PID
  `taskkill` is deliberately not attempted). A host-supplied Job Object adapter
  closes its handle on normal exit to clean remaining members. POSIX cleans its
  process group after normal exit.
- A POSIX child that deliberately creates a new session/group escapes the
  group kill (documented residual); a Windows child that deliberately escapes
  the job/tree is likewise outside the kill guarantee.
- Redaction is heuristic; unknown secret shapes or secrets split across
  long-line frame boundaries can leak. Raw blobs are exact/unredacted by design
  and remain task-local and sensitive.
- No interactive commands, TTY/PTY, stdin, or background service support;
  overflow beyond the stored cap is counted but discarded; no blob GC.
- Test hooks are not exposed in production; a hook exception rejects the
  executor promise to simulate a crash and intentionally does not kill an
  in-flight child (test cleanup owns orphan removal).
- No contract defect was found; frozen files (`packages/contracts/**`,
  `packages/conformance*/**`, docs frozen files, schemas, tests fixtures,
  vendor) were not modified.
