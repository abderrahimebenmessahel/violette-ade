# Command Tool Adjudications — Review of the 2.1.0 Proposal

- **Review baseline:** `docs/agent-command-v0.5.0-design`, `b7bfb87`; product
  baseline `walking-skeleton-v0.4.0` (`2916cf6`, product `6972680`).
- **Method:** For each manager ruling, check the binding design text, the frozen
  2.0.0 contracts, and the implementation surface at `b7bfb87`. “Confirm” means
  the ruling is consistent and implementable as stated (possibly with a
  clarification); “challenge” means the proposal or code contradicts it or
  leaves it non-binding.

## Rulings

| # | Manager ruling | Verdict | Short reason |
|---|---|---|---|
| a | Fixed shell only; no configurability | **Confirm** | Fixed `cmd.exe /d /s /c` / `/bin/sh -c` is explicit and justified; no user shell/profile is needed for v0.5.0. Exact Windows quoting/control-character handling still needs a concrete recipe and tests (HI-06). |
| b | No env/credential injection | **Confirm with caveat** | Exhaustive allowlist excludes runtime/provider secrets and `NODE_OPTIONS`/proxies/agent variables; it does not prevent reading user credential files, and allowlisted `HOME`/`APPDATA`/`PATH` are capability surfaces. That limitation is already a non-claim but must stay explicit. |
| c | Raw output blobs retained with no GC; task disk warning applies | **Challenge (not yet binding)** | `ADR-0006` lists blob retention as an **open question**, not a ruling (`ADR-0006:656-660`); the task disk metric soft warning exists in `ADR-0004:564-567`, but the proposal never explicitly accepts/applies it to command output blobs or restates it in the contract delta. Need a binding decision or retention rule. |
| d | Fixed timeout bounds 1 s–600 s, default 120 s | **Confirm** | Constants and manifest agree (`ADR-0006:338-341,661-665`; `CONTRACT_2_1_0_PROPOSAL.md:101-103,384-390`). Open question is whether users may configure bounds later, not whether v0.5.0 uses these defaults. Timeout is wall-clock only; resource limits remain absent (HI-07). |

---

## (a) Fixed shell only, no configurability

**Ruling:** Windows uses fixed `cmd.exe /d /s /c`; POSIX uses fixed `/bin/sh
-c`; v0.5.0 offers no shell selection.

**Adjudication: Confirm.**

- `docs/adr/ADR-0006-agent-command-execution.md:264-281` fixes both shells,
  resolves `cmd.exe` from the system root (`%SystemRoot%\System32\cmd.exe`), and
  gives the rationale (no AutoRun, no execution-policy/profile variance, no
  login shell).
- `docs/contracts/CONTRACT_2_1_0_PROPOSAL.md:111` still rejects `bash`,
  `shell`, `exec`, and other names as `TOOL_NOT_ALLOWED`.
- `docs/integration/COMMAND_TOOL_INTERFACE.md:301-305` requires direct spawn
  with `shell: false`, no user profile/rc/AutoRun.
- `docs/adr/ADR-0006-agent-command-execution.md:646-650` explicitly defers
  configurable shells to a later product decision.

**Caveats / necessary clarification:**

- “Fixed shell” does **not** by itself define the exact Windows command line.
  `cmd.exe /d /s /c` quote-stripping and Node/libuv argument quoting are not
  specified; the approval card must not claim exact execution equivalence
  until a concrete argv/quoting recipe and tests exist (finding HI-06 in
  `COMMAND_CONTRACT_REVIEW.md`).
- The fixed shell and control characters/newlines can change visual/parsed
  semantics on the approval card. The card must display control/bidi
  characters safely or reject them, while showing the exact bytes.

**No change to ruling required for v0.5.0**, subject to resolving HI-06.

---

## (b) No env/credential injection

**Ruling:** A fixed environment allowlist is passed; no provider keys,
automation token, or secrets are injected; no per-command environment override
in v0.5.0.

**Adjudication: Confirm the allowlist, challenge any stronger
“secret-free” reading.**

**Evidence:**

- `docs/adr/ADR-0006-agent-command-execution.md:298-313` gives the exact
  allowlist:
  - Windows: `PATH`, `PATHEXT`, `SystemRoot`, `WINDIR`, `SystemDrive`,
    `ComSpec`, `USERPROFILE`, `USERNAME`, `USERDOMAIN`, `APPDATA`,
    `LOCALAPPDATA`, `TEMP`, `TMP`.
  - POSIX: `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `LC_CTYPE`,
    `TZ`, `TMPDIR`.
  It excludes `VIOLETTE_*`, provider/automation/cloud/credential patterns,
  proxies, `NODE_OPTIONS`, and SSH/GPG agent variables; `stdin` is closed and
  there is no TTY/PTY.
- `docs/integration/COMMAND_TOOL_INTERFACE.md:306-309` requires constructing a
  fresh environment from the allowlist and never spreading `process.env`.
- `docs/adr/ADR-0006-agent-command-execution.md:462-467` explicitly says the
  child still has the user's filesystem privileges and can read credential
  files/keychains/browser profiles.
- `docs/adr/ADR-0006-agent-command-execution.md:651-655` leaves per-command
  env/credential injection as an open product question.

**Caveats / challenge:**

- `HOME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`/`TEMP` and inherited `PATH`
  are allowlisted capabilities; they can expose user configuration, tool
  configs, and credential stores to the command. This is not an env-injection
  defect, but “no secrets” must be stated as “no runtime/provider/automation
  secrets in the child environment,” not “the command has no access to
  secrets.”
- `PATH` is inherited, so a user-writable PATH entry can shadow tools; not new
  to a user-privileged command, but worth a non-claim.
- No test plan case explicitly verifies that `npm_config_*`, `HTTP_PROXY`,
  `HTTPS_PROXY`, `ALL_PROXY`, `SSH_AUTH_SOCK`, `GPG_AGENT_INFO`, or
  `NODE_OPTIONS` are absent. `CMD-V10` lists provider key, automation token,
  `VIOLETTE_E2E`, cloud keys, and `NODE_OPTIONS`; expand it to cover proxies,
  npm config env, SSH/GPG variables, and case-variant names on Windows.

**Required follow-up:** Keep ruling as fixed allowlist; add the expanded
negative env tests and wording caveat. No capability expansion in v0.5.0.

---

## (c) Raw output blobs retained with no GC; task disk warning applies

**Ruling:** Raw stdout/stderr are stored in task-local blobs with no automatic
deletion or GC; the existing task disk-usage warning applies.

**Adjudication: Challenge as a binding decision; it is not currently recorded
as one.**

**Evidence:**

- `docs/adr/ADR-0006-agent-command-execution.md:656-660` puts command output
  blob retention in **Open product questions**, saying only “v0.5.0 default is
  retain with task blobs and never auto-delete.” That is not a confirmed
  manager ruling in the binding decision summary or compliance checklist.
- `docs/adr/ADR-0006-agent-command-execution.md:626` explicitly lists “automatic
  blob retention/GC” as a non-claim; `:478-500` says raw output blobs contain
  exact, sensitive bytes and are task-local, per-task.
- `docs/adr/ADR-0004-task-isolation-and-worktrees.md:564-567` defines the
  per-task disk metric and soft warning (default 2 GiB) with no automatic
  deletion/truncation/GC; `:627` records disk growth as a risk with retention
  left to a product question.
- `docs/adr/ADR-0006-agent-command-execution.md:395-401` caps stored output at
  1 MiB per stream (2 MiB per command), but command execution count is bounded
  only by run iterations/batches (`maxToolIterations` default 8, max batch 8);
  across many runs, retained output can grow without a product retention rule.
- The contract proposal and interface do not mention the task disk warning,
  command-output disk metric, or archive/remove behavior.

**Consequence if simply confirmed:** Raw command output (potentially containing
secrets) is retained until explicit task removal; the only signal is the
2 GiB task disk soft warning. That may be acceptable, but the design must state
it as a binding policy and verify the metric includes blobs.

**Required follow-up:**

1. Either move this from open question to a binding v0.5.0 decision in
   ADR-0006/CONTRACTS, explicitly saying: raw output blobs are task-local,
   retained on archive, counted in task disk metrics, covered by the 2 GiB
   soft warning, and never auto-deleted; or
2. Define a concrete retention/GC policy (e.g., delete on archive/removal,
   cap total command output blobs per task) and safety bounds.

The first is minimal for v0.5.0, but must be written as a decision, not an open
question. Also verify `listTasks`/disk metric includes `blobs` and that
approval/transcript UI can show a per-task warning.

---

## (d) Fixed timeout bounds 1 s–600 s, default 120 s

**Ruling:** Every command has default 120,000 ms, minimum 1,000 ms, maximum
600,000 ms; no infinite timeout.

**Adjudication: Confirm.**

**Evidence:**

- Constants: `docs/contracts/CONTRACT_2_1_0_PROPOSAL.md:101-103`
  (`COMMAND_DEFAULT_TIMEOUT_MS = 120_000`, `COMMAND_MIN_TIMEOUT_MS = 1_000`,
  `COMMAND_MAX_TIMEOUT_MS = 600_000`); JSON Schema: `:120-123` (`timeoutMs`
  integer minimum 1000 maximum 600000); manifest: `:384-386`.
- Behavior: `docs/adr/ADR-0006-agent-command-execution.md:338-341` (default,
  min, max, effective timeout hashed/shown, timing starts at spawn and ends
  when tree reaped); `:371-379` defines spawn failure/timeout/cancellation/kill
  failure; `:661-665` leaves future configurability as a product question.
- `docs/integration/COMMAND_TOOL_INTERFACE.md:212-226` passes normalized
  timeout into the executor.
- `packages/contracts/schemas/v2/common.schema.json` has no conflicting timeout
  contract; this is new tool-only schema.

**Caveats:**

- “Timeout” is wall-clock only; there is no CPU/memory/disk cap (HI-07).
- The 1.5 s POSIX SIGTERM→SIGKILL grace and final reap wait must be bounded and
  included in the effective timeout accounting; otherwise the wall-clock bound
  can exceed 600 s + kill grace. The design should state whether kill/reap time
  is inside the 600 s or additional.
- Timeout-vs-cancel race has no precedence rule (LO-02). State that the first
  durable terminal command outcome wins and cancellation still terminalizes the
  run; add a race test.

**No change to ruling required**; add the timeout/grace accounting and race
specification when fixing CR-01/LO-02.

---

## Unresolved questions left by the proposal

### Product questions already listed by the proposal

1. **Shell configurability later** (`ADR-0006:646-650`): PowerShell/Git Bash/
   per-task profiles; v0.5.0 fixed shell confirmed.
2. **Per-command environment/credential injection later**
   (`ADR-0006:651-655`): no env args in v0.5.0; fixed allowlist confirmed.
3. **Command output blob retention** (`ADR-0006:656-660`): not actually
   resolved; see ruling (c) above. This is the one listed question that blocks a
   clean v0.5.0 contract statement.
4. **Timeout configurability** (`ADR-0006:661-665`): v0.5.0 fixed bounds
   confirmed; future project/task defaults or higher max undecided.

### New unresolved questions created by this review

5. **Cancellation architecture:** who owns the per-command abort handle, and
   how does `command.run.cancel` emit `run.cancel_requested` before a locked
   command finishes? (CR-01; must be resolved before implementation.)
6. **Mixed-version Compile:** should 2.1.0 `canonSnapshot` rows be a
   version-dispatched union, or should a task branch avoid mixed versions /
   require a new branch on contract upgrade? (HI-01.)
7. **Non-zero exit status:** should `tool.finished` / `ToolExecuteResult.status`
   remain `succeeded` for `exit 1`, or should the contract expose a distinct
   command outcome/status? (HI-04.)
8. **Command approval oracle:** should the runtime hard-forbid auto-approval
   of `command` via `AgentLoopOptions.approve`, or is a product-driver
   convention sufficient? (HI-05; review recommends hard-forbid.)
9. **Approval equivalence/control characters:** may `command` contain CR/LF,
   bidi controls, and ANSI escapes; if so, how are they displayed/escaped while
   preserving the exact executed bytes? (HI-06.)
10. **DOS/resource exhaustion:** is unbounded CPU/memory/disk/fork behavior an
    accepted residual risk of user-approved commands, or does v0.5.0 need
    limits/quota/non-claim wording? (HI-07.)
11. **Proposal blob access:** what trusted session/task binding gates
    `CommandProposalReader`, and may the renderer ever read raw command text for
    another task? (MD-02.)
12. **Cross-version coexistence:** may a 2.0.0 and 2.1.0 client share a task/
    sidecar subscription, or is the branch version a hard barrier? (MD-06.)
