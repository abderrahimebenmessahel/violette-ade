# Shell Integration — Real A1–A4 Runtime in the Theia Shell

> **Historical record (commit `fa37a82`).** The in-process E2E model loop,
> separate E2E project/storage root, and “no provider-turn producer” limitation
> described below are superseded by
> [PRODUCT_LOOP.md](PRODUCT_LOOP.md). The current product path starts a
> sidecar-hosted agent driver from `command.task.start`, streams through the
> real sidecar, resumes after the existing approval/execute commands, and
> completes through the existing `completeRun` path. This document remains the
> record of the Shell Integration baseline.

- **Owner:** A5 (Shell Integration)
- **Baseline:** `cf239faa0d2b5f8d4dc5224cddf873d273b23a16` (`integration/runtime-composition`)
- **Contract:** wire `2.0.0`, RPC `2.0`, Canon `2.0.0`; pack erratum `2.0.1`
- **Toolchain:** Node `22.24.0`, npm `10.9.9`, Electron `45.4.1`, Theia `1.77.1`
- **Host:** Windows `10.0.26300 x64`
- **Tree changed:** `apps/ade/**` and this document only

The desktop shell's **normal path now uses the real A1–A4 composed runtime**. The
shell never appends a durable row, never allocates a seq, and never speaks a second
wire protocol. No runtime package, frozen contract, conformance test, schema, A6 test,
script, CI file, vendor tree, or spike was modified.

---

## 1. What changed

| Area | Before (walking skeleton) | Now |
|---|---|---|
| Client | hand-written JSON-RPC framer (`json-lines.ts`) | **A3 `@violette/client-sdk` `SidecarClient`** |
| Sidecar argv | `--dir <project>` | normative argv from RUNTIME_COMPOSITION §2.1 |
| Composition | none (`--composition` absent) | packaged `skeleton-composition/dist/index.js` |
| Storage | `<project>/.violette` (test runtime) | `<userData>/violette/projects/<key>/{canon,blobs}` |
| Review data | test-runtime JSON artifacts | **A4 `ReviewService`** over the runtime's blob store |
| Test runtime | `resources/test-resources/test-runtime` | **removed**; not in the package |
| E2E surface | always absent | present only in an E2E build + `VIOLETTE_E2E=1` |

Deleted: `src/node/runtime/json-lines.ts`, `test/json-lines.test.ts`,
`test/runtime-host.test.ts` (test-runtime driven), `apps/ade/test-runtime/**`,
and the old test-runtime screenshots/JSON under `apps/ade/evidence/`.

Added: `src/node/runtime/storage.ts`, `src/node/runtime/resources.ts`,
`src/node/e2e/control.ts`, `src/node/e2e/model-loop.ts`,
`src/common/e2e-build.ts`, `src/browser/e2e-control.ts`,
`src/browser/e2e-contribution.ts`, `test/real-sidecar.test.ts`,
`scripts/stage-runtime.mjs`, `scripts/build-prod.mjs`, `scripts/build-e2e.mjs`,
`scripts/clean-lib-test.mjs`, and a rewritten `scripts/packaged-smoke.mjs`.

`client-sdk-adapter.ts` keeps its exported port (`RuntimeClientSdk`,
`createRuntimeClientSdk`, `createSidecarLaunchSpec`) and every call site in
`host.ts`; only its body is now the ratified A3 client.

---

## 2. Production sidecar path and lifecycle

### 2.1 Packaged resources

```
<install>/resources/runtime/runtime-host/dist/bin/sidecar.js       (A3)
<install>/resources/runtime/skeleton-composition/dist/index.js     (production composition)
```

`scripts/stage-runtime.mjs` copies both from `packages/runtime-host/dist` and
`packages/skeleton-composition/dist/index.js`, then writes
`resources/runtime/manifest.json` with both SHA-256 digests. The A6 entry
(`dist/a6/index.js`) is deliberately not packaged: it is verification surface, not
the product entry. `electron-builder.yml` ships exactly `resources/runtime`; the
former `test-resources/test-runtime` entry is gone.

Observed in the packaged application (from the OS process command line):

```text
Violette ADE.exe resources\runtime\runtime-host\dist\bin\sidecar.js
  --storage-root <userData>\violette\projects\<key>
  --canon-dir    <storage-root>\canon
  --blob-dir     <storage-root>\blobs
  --project-root <E2E project root>
  --project <slug> --task main --branch main
  --composition <resources>\runtime\skeleton-composition\dist\index.js
  --subscription-queue 512 --max-frame-bytes 1048576
```

No `--dir`, no `--provider`, no credential.

### 2.2 Lifetime rules implemented

- **EOF is the primary parent-lifetime signal.** `SidecarClient.close()` ends stdin;
  the sidecar drains, ends subscriptions, and releases the Canon lease last. A backend
  crash closes the pipe, so the child sees EOF.
- **Permanent stdout reader.** `SidecarClient.attach` installs the `data` listener
  before `initialize`; nothing in `apps/ade` pauses stdout. Parsing is independent of
  UI rendering.
- **One writer.** `AdeRuntimeHost.start()` kills and awaits `waitForExit(5s)` on a
  previous client before spawning a replacement; `stop()` waits for exit. The backend
  serializes project switch, restart, and command admission on one lifecycle chain.
- **Restart.** Exit → bounded exponential backoff (750 ms → 10 s, 10 attempts) → new
  sidecar → `initialize` → `subscribe(afterSeq = last applied seq)`. The shell never
  allocates seq.
- **Backend supervision** is unchanged: same learned port, main-process token reused,
  no reload, single-instance routing, per-window task route.
- **No permanently blocked lease.** Proven by killing the sidecar and the backend
  mid-session (`restart`, `sidecar` scenarios) and by the integration test that
  hard-kills the writer and asserts the restarted writer holds the lease.

### 2.3 Commands and execute ownership

- User-approved `write`/`edit`: `command.tool.decide` records the durable approval;
  the mutation happens on exactly one `command.tool.execute` for the same
  `(toolCallId, proposalHash)`. `decide` alone leaves the file untouched.
- `read` is policy-approved by the runtime and executed inside the runtime; the shell
  sends nothing extra.
- A duplicate execute is refused with `TOOL_ALREADY_FINISHED`; the second is never a
  second mutation.
- Reconciliation is `command.tool.reconcile` with an explicit human `decisionId`.

### 2.4 Streaming

`SidecarClient.onStream(listener)` is registered once per client. Frames are
`durable: false`, carry no seq, and are never replayed; durable state comes only from
the `subscribe(afterSeq)` iterator (contiguous, duplicate-suppressed). On
`BACKPRESSURE` the adapter calls `client.resync(subscription)` from `lastSeq` and keeps
draining; `EVENT_GAP` fails closed instead of skipping a row.

The live sidecar has **no producer** (A3 exposes no provider-turn RPC), so no
live-token-streaming claim is made. See §9.

---

## 3. Production storage

```
<userData>/violette/projects/<storageKey(projectId)>/{canon,blobs}
```

`<userData>` is Electron's `app.getPath("userData")`; the supervisor exports
`VIOLETTE_STATE_DIR=<userData>/violette` to the forked backend. `projectId` embeds a
SHA-256 prefix of the canonical project path, so the mapping is stable per project and
distinct for same-named folders. `resolveProductionStorage` rejects non-absolute
paths, any storage inside the project root, and Canon == blobs before anything opens;
a violation fails closed and spawns nothing.

The model's tool-confined project root cannot reach Canon frames, the writer lease, or
content blobs.

No credential or raw provider key appears in argv, events, logs, or storage paths.

---

## 4. Review data

`RuntimeHostReviewSource` builds the mutation record from the exact durable payload
pair (`tool.started` + `tool.finished`) with A4's `mutationRecordFrom`, opens A4
`ReviewService` over the runtime's external blob directory, and maps the result to the
renderer's `ReviewDocument`:

- exact before text from the verified pre-image blob (hash-checked against
  `baseContentHash`);
- exact after text from the current file, labelled exact only while it equals
  `postContentHash`; `drift: true` otherwise;
- `binary`, `missing`, `truncated` (256 KiB per side) states;
- `preImageRef`, `proposalHash`, `directorySync`, `verification`, and the A4 diff
  (`recorded_patch` or `recomputed`);
- the renderer receives only this document. There is no renderer blob-read method, no
  Canon writer in the shell, and no direct Canon read in the renderer.

---

## 5. E2E control surface

`window.__violetteE2E` is installed only when **both** hold:

1. the package was built with `E2E_BUILD = true` (`npm run build:e2e`; the committed
   `src/common/e2e-build.ts` is always `false`), and
2. the backend was launched with `VIOLETTE_E2E=1` and `VIOLETTE_E2E_ROOT`.

Methods: `ready`, `runtime`, `boot`, `startTask`, `proposeWrite`, `decide`, `approve`,
`decideAndExecute`, `execute`, `cancel`, `review`, `events`, `canonHead`, `tools`,
`openTerminal`, `terminalRun`, `runModelLoop`, `openReview`.

`runtime()` reports `kind: "composed"`, `contractVersion`, `sidecarPid`, `backendPid`,
`canonPath`, the packaged sidecar/composition paths, `tools`, and durable events.
`writerPid` is **test-only delivery metadata**: the pid of the sidecar process that
delivered the row, held in host memory, never written to Canon, never added to a frozen
event schema. Rows older than the current writer session report `null` rather than a
guessed pid; the packaged `sidecar` scenario proves historical rows keep the pid of the
process that delivered them and new rows belong to the recovered writer.

The normal build never installs the surface (§6.4).

### 5.1 The packaged model loop

The frozen command catalog has no provider-turn command, so a live sidecar cannot run a
model turn. To exercise the composer/model/tool loop in the packaged app, the E2E
backend opens the **real composition module** (the same packaged artifact the sidecar
loads) on a separate E2E-only project and storage root and drives A1's documented
`runAgentLoop` with a deterministic local provider (`violette-e2e-local`,
`transport: "fake"`, no network, no credential).

That path uses the real RuntimeCore, real Canon/Compile/Blob, real execution gateway,
and real A4 review. It is reachable only through the gated E2E surface, uses a separate
storage root so it never competes for the product project's writer lease, and is **not
the product path**. See §9 for the routed issue.

---

## 6. Verification results

`PASS` means the command ran on this host with the pinned toolchain. `NOT_RUN` is never
presented as a pass.

### 6.1 Shell unit tests and real-runtime integration tests

Command: `npm run test:unit` in `apps/ade` (compiles the shell, then `node --test`).

**PASS — 27 tests, 27 pass, 0 fail, 0 skipped.** The suite includes:

| Group | Coverage |
|---|---|
| Contract parity | frozen version, event/command catalogs, no added RPC method |
| Transport wiring | normative argv: no `--dir`, packaged composition, no `--provider`, no pid env hack |
| Storage | absolute/outside-project validation, Canon ≠ blobs, stable per-project key |
| **Real sidecar** | real `dist/bin/sidecar.js` + real composition: initialize 2.0.0/2.0, durable startup row, subscribe, `startTask`, propose → decide (no mutation) → exactly one execute, duplicate execute refused, exact A4 review, cancel = one terminal row, hard kill → lease takeover + `runtime.restarted` + strict seq, test runtime absent, missing composition fails closed with no spawn |
| Review source | exact before/after from A4 blobs, drift, binary, unavailable, 256 KiB bound |
| View model | sequential runs, duplicate/out-of-order seq, approval binding, denial, unresolved outcome survives cancel, stale base, stream clearing, late events, foreign task, invalid envelopes |

### 6.2 Unsigned packaged launch and scenarios

Command: `npm run test:packaged` →
`apps/ade/evidence/shell-integration-2026-12-15T15-53-28-480Z.json`.

**PASS — 121 checks, 121 pass, 0 fail** across 13 scenarios, driven through
`window.__violetteE2E` against the real runtime.

| Scenario | Checks | What it proves |
|---|---|---|
| `launch` | 25 | unsigned (`NotSigned`); real composed runtime; live distinct sidecar/backend pids; tools exactly `read/write/edit`; every event has a numeric `writerPid` equal to the sidecar and never the backend; packaged sidecar + composition paths; Canon outside the project; Canon file hash; no test runtime in the package; real sidecar argv (OS-read) with `--composition`, no `--provider`, no `--dir`, storage under userData outside the project |
| `loop` | 17 | composer → model → `read` tool → result → `write` proposal → approval → **one** mutation → exact pre/post text + diff → `run.completed`; Monaco diff opened from A4 review; contiguous seq |
| `loop-cancel` | 7 | cancel while a provider turn is in flight: `run.cancelled` exactly once, no tool, no `run.completed`/`run.failed`, no mutation |
| `approval` | 14 | UI path `decide` → `execute` mutates once; second execute `TOOL_ALREADY_FINISHED`; one `tool.finished`, one `tool.approved`; A4 review exact with pre-image ref; Monaco diff |
| `sequential` | 6 | second run after a terminal first run gets a new `runId`; seq contiguous; no duplicate event ids |
| `cancel` | 3 | one `run.cancelled`; a repeat cancel is answered, not re-applied |
| `stale` | 6 | external modification after proposal: execute reports a returned failure, external bytes survive, one `tool.failed` with `sideEffectPossible=false`, no `tool.finished` |
| `restart` | 6 | backend kill → new backend, same window (`timeOrigin` unchanged), seq continuous, `runtime.restarted`, new writer |
| `sidecar` | 7 | sidecar kill → recovery, no duplicate ids, contiguous seq, `runtime.restarted`; historical rows keep their writer pid, new rows belong to the recovered writer |
| `race` | 9 | two packaged windows: exactly one approval winner, loser `TOOL_NOT_APPROVED`, one execute succeeds, second refused, one mutation on disk, one durable approval |
| `replay` | 6 | close and reopen: transcript event identities replay in order, contiguous seq, still contract 2.0.0 |
| `terminal` | 11 | user terminal opens and runs a command (exit 0, visible output); agent tools remain `read/write/edit`; the terminal is not a runtime event source |
| `normal` | 4 | a normal (non-E2E) build never exposes `window.__violetteE2E`; ships no test runtime; still starts the real runtime on its normal path; no `--provider` |

Every screenshot is under `apps/ade/evidence/runs/2026-12-15T15-53-28-480Z-all/`;
the loop's full result is in `loop/model-loop.json`.

### 6.3 Package identity

| Item | Value |
|---|---|
| Executable | `dist-release2/win-unpacked/Violette ADE.exe`, **249,978,368 B** |
| SHA-256 | `c39d3d25dab582c6906cfbc36a91f78b1bd0df65c4c89d5adbbe2d3acbfa867f` |
| Authenticode | `NotSigned`, signer `null` (`npm run verify:unsigned`) |
| `app.asar` | 157,014,654 B |
| Unpacked package | 547,667,740 B, 343 files |
| Native addons present | `drivelist`, `native-keymap`, `keytar`, `node-pty` |
| Gate-hack scan | `npm run verify:no-gate-hacks` → `ok: true`, `findings: []` |

This build only; no byte-for-byte reproducibility is claimed.

### 6.4 Normal build check

`npm run build:prod` (asserts the committed `E2E_BUILD = false`) produced
`dist-release-normal`, which was launched without E2E environment variables and with a
pre-seeded last project. **PASS:** `window.__violetteE2E` was absent, the real runtime
became ready on the normal path, and no test runtime was present. The normal package
directory was removed afterwards so exactly one executable remains under `apps/` for A6
discovery; the check is recorded in the evidence JSON.

### 6.5 NOT_RUN

| Item | Reason | Owner |
|---|---|---|
| Packaged unknown-outcome + reconciliation | Inducing a post-rename ambiguous outcome needs the runtime's fault-injection seam; the production composition injects no faults and the sidecar exposes no hook. A6's real `INT-08` covers reconciliation against the real composition. | A6 |
| External model provider smoke | No provider is configured by design. The sidecar has no credential boundary, so an `http` provider would require an A3 secret-boundary extension. The deterministic local provider is the only model path exercised. | A1/A3/A6 |
| Live token streaming | The sidecar has no provider-turn producer; `onStream` is wired and unit-covered but never receives a live frame. | A3 |
| `run.completed` over the sidecar | The frozen command catalog has no run-completion command (§9). | A1/A3 |
| Standard native toolchain build | This host has no Visual Studio/Windows SDK. Addons came from the accepted desktop gate's Electron-45 build cache; `prepare:native` was not run. No shim or fallback exists. | A6/CI |
| GitHub Actions | Not executed from this worktree; no green-CI claim. | A6 |

---

## 7. The old test runtime is gone

- `apps/ade/test-runtime/**` deleted.
- `electron-builder.yml` no longer stages `test-resources/test-runtime`.
- The packaged `launch` and `normal` checks scan the installed `resources` tree for
  `test-resources` / `test-runtime` names and fail if present.
- The test-only review source and the test-runtime-driven host test were deleted.
- No test-runtime result is presented as real evidence; the old screenshots and JSON
  were removed from `apps/ade/evidence/`.

---

## 8. Issues routed to runtime and verification owners

1. **A3/A1 — no provider-turn RPC on the sidecar.** A live sidecar cannot run a model
   turn, so the product composer cannot drive a provider and `onStream` has no
   producer. The packaged loop therefore runs the real composition in-process behind
   the gated E2E surface. Needed: an A3-owned turn entry (or an A1 loop entry exposed
   through the documented host interface). This is a wire-surface decision, not
   something Shell Integration may invent.
2. **A1/A3 — no run-completion command in the frozen catalog.** `completeRun` exists on
   A1 but no command reaches it. Over the sidecar a run can only become `cancelled`;
   the product UI can never show `run.completed`. Needs a catalog decision (a MINOR
   contract change) or an accepted, documented limitation.
3. **A6 — packaged E2E discovery and the normal build.** The normal-build check needs a
   second package that must not remain under `apps/` (A6 discovery requires exactly one
   executable). It is removed after the check. If A6 wants to re-run it, rebuild with
   `npm run build:prod` and point `VIOLETTE_NORMAL_APP` at it.
4. **A6 — security-scan scope.** The previous `SEC-NETWORK-EGRESS` findings included
   `apps/**`. The test runtime and its provider fixtures are gone, but the scan scope
   should still exclude the Theia shell (or allowlist it) and be re-run.
5. **A6 — unknown-outcome packaged case.** See §6.5; INT-08 is the real evidence today.

---

## 9. Accepted non-claims

- No external model provider. The only model path exercised is the deterministic local
  provider, and it runs only in an E2E build through the real RuntimeCore.
- No live token streaming over the sidecar.
- No `run.completed` on the product (sidecar) path.
- The packaged model loop is an E2E-only in-process path, not the product loop.
- `writerPid` is delivery metadata, not a contract field; it is not in Canon or any
  frozen schema.
- The E2E control-surface module is compiled into the shared artifact; exposure is
  gated by a compile-time constant plus `VIOLETTE_E2E=1`. A normal build never installs
  it (verified at runtime), but the identifier may exist in the bundle.
- No signing, notarization, auto-update, installer, or uninstaller.
- No power-loss durability; Windows directory sync is `unsupported_platform`.
- No native standard-toolchain build on this host; no byte-reproducible package.
- No performance, retention, or large-branch measurement.
- One project, one task, one sidecar pipe per backend; no multi-project UI.
- The terminal capture in the E2E surface is a test projection, not a runtime event.
- Review diffs are A4 display diffs, not a minimal patch format.
- The shell's `common/contracts.ts` remains a parity-tested copy, not the normative
  package.

## 10. Final release

Not declared here. Final integrated verification belongs to A6 and the coordinator.
