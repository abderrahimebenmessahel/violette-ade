# Product Loop Integration — the real sidecar hosts the agent loop

- **Owner:** Product Loop Integration
- **Baselines merged:** Runtime Composition `cf239faa`; Shell Integration
  `fa37a82`; Verification Hardening `35aa8d8`
- **Merge commit:** `d0b4f7f6a1a353f4ea814a5268c3122f61547344`
  (`merge: shell integration over runtime composition and verification hardening`)
- **Contract freeze:** `contracts-v2.0.0` (`1185dda`), pack erratum `2.0.1`
- **Wire contract:** `2.0.0`; RPC `2.0`; Canon `2.0.0` — **unchanged**
- **No new command/event types, no schema edit, no RPC version change**
- **Source/tests/package inputs under test:**
  `70c23c9869942855cad62514b0ca325859d13871` (includes the packaged-workflow
  E2E build and the review fixes below)
- **Production CI gate commit:** `70c23c9869942855cad62514b0ca325859d13871`
- **Clean evidence run:** `fcabd219-1cee-4496-93a8-5925eca0eef1` (auto mode,
  git head `70c23c9`, `dirty: false`)

This document is about the **product path**. The runtime and shell were already
individually verified, but the sidecar could not run a provider turn or finish a
run. The previous A5 packaged model/tool loop ran the real composition
*in-process* in the Theia backend on a separate E2E storage root. That was an
E2E substitute, not the product composer path. This task removes it.

---

## 1. Existing command semantics used (no new wire command)

The frozen catalog is unchanged. The product path uses exactly:

| Existing command | Product use |
|---|---|
| `command.task.start` | Admits the run, writes `run.started` + `user.message`, returns normally. When an explicit provider is configured, A1 starts one background agent driver for that run. |
| `command.run.cancel` | Aborts the in-flight provider turn or pending approval through the frozen run/tool state machine. A cancelled run never later completes. |
| `command.tool.decide` | Records the durable user approval (or denial) for the exact `(toolCallId, proposalHash)`. It never executes a mutation. |
| `command.tool.execute` | Executes the approved proposal exactly once, then the sidecar driver resumes the provider loop with the bounded tool-result projection. |
| `command.tool.reconcile` | Remains the only way to resolve an `outcome_unknown` mutation; a blocked/unresolved run never completes. |

There is **no `run.complete` command, no provider-turn RPC, and no added JSON-RPC
method**. `violette/initialize` gains one additive, host-level diagnostic field,
`provider { configured, providerId, model, transport }`, used only to gate the
composer; it is not a frozen schema. `RunPolicy`, command envelopes, event
payloads, error codes, and Canon framing are untouched.

---

## 2. Sidecar-hosted agent driver

`RuntimeCore` (`packages/runtime-core/src/runtime-core.ts`) now owns one
background driver per admitted run:

1. `startTask` admits the run and returns. If `provider` is explicitly configured
   and the run is `running`, `beginDriver(runId)` schedules the driver.
2. The driver constructs the provider once with the existing explicit
   configuration path:
   - `http`: existing `createProvider()` (explicit base URL, `SecretRef`,
     `networkEnabled`; the sidecar still fails closed without a credential
     boundary);
   - `fake`: only an injected, build-designated provider factory (the E2E build
     below). A normal build has no factory and refuses a fake configuration.
3. The driver calls the actual A1 `runAgentLoop(provider, options)` API. One
   turn is in flight at a time; `startTurn` still enforces
   `TURN_IN_PROGRESS`. A driver map keyed by `runId` guarantees exactly one
   active driver per run; a replayed `command.task.start` never starts another.
   A `runAgentLoop` result of `status: "failed"` (for example a propose/execute
   error) is converted into the existing `provider.failed` + `run.failed`
   terminal rows by the driver, so a failed driver can never leave a run
   `running` with no driver. A replay of an already-completed
   `command.run.cancel` returns its cached result before aborting anything, so it
   cannot cancel a later run's in-flight turn.
4. Provider deltas/tool calls are converted by A1's existing stream-frame
   producer. A new optional `streams` sink publishes each frame to the
   composition's `StreamHub`; A3's `runSidecarHost` forwards it over the
   existing `violette/event` notification. Frames stay `durable: false`, have no
   seq, and are never replayed. Durable `provider.message_completed` remains the
   completion authority.
5. A policy-approved `read` executes inside the loop exactly as before (no human
   gate, `approvedBy: "policy"`), and its bounded/redacted projection is fed to
   the next provider turn.

Models/builds: `RuntimeCoreOptions` gains additive host-level `streams` and
`providerFactory`; A3's `HostedRuntime` gains the additive `provider` summary.
Neither is a frozen contract port.

---

## 3. Approval pause and resume

Provider-originated write/edit flows through the frozen state machine:

1. The provider turn yields a `tool_call`; A1 proposes it with a fresh runtime
   `toolCallId` (`origin: "provider"`, provider id as metadata).
2. The proposal reaches `awaiting_approval`. `runAgentLoop` returns
   `status: "awaiting_approval"`; the driver parks model progress and stores
   `{ toolCallId, proposalHash, providerToolCallId }`.
3. The UI renders the existing approval card. `command.tool.decide` records the
   approval only. **The approved write/edit is never auto-executed.**
4. `command.tool.execute` performs exactly one mutation. After it returns, the
   driver calls the same `projectToolResult` producer used by the in-loop path,
   emits the durable `tool.result_projected` row, and resumes
   `runAgentLoop` with `options.messages` built from durable
   user/assistant history plus the bounded `role: "tool"` projection.
5. Denial is terminal for the tool and ends model progress; the run stays
   `running` per the frozen state machine (no completion). Cancellation
   terminates the run through `command.run.cancel` and wakes/removes the driver.
   A definitive failed execution (`status: "failed"`) is projected and the loop
   may continue, matching the in-loop A1 behavior. `outcome_unknown` blocks the
   run; the driver stops and never completes it. No duplicate driver is started
   after approval, resume, reconnect, or a replayed start command.

---

## 4. Run completion

On a final provider completion with:

- the run still `running`;
- no outstanding tool (awaiting approval/approved/executing);
- no provider turn in flight;
- no task-scoped unresolved mutation;
- the same `runId` still active;

the driver invokes the existing `completeRun()` checks and behavior. That is the
only path that appends `run.completed`; it is appended exactly once. A cancelled
run is terminal and can never later complete. A blocked/unresolved run cannot
complete. Sequential `command.task.start` calls create independent runs and
independent drivers.

---

## 5. Streaming evidence

- Producer: A1 `startTurn` (real provider deltas and tool-call frames).
- Delivery: `RuntimeCoreOptions.streams` → skeleton composition `StreamHub` →
  A3 `runSidecarHost` → `SidecarServer.publishStreamFrame` → existing
  `violette/event` → A3 `SidecarClient.onStream` → shell view model/UI.
- Properties: `durable: false`, no `seq`, no Canon row, no replay; bounded queue
  drops only ephemeral frames. Durable `provider.message_completed` clears the
  stream and is the final transcript.
- Ordering: a frame can overtake the durable `provider.started` row under
  transport backpressure. The shell view model buffers such a frame briefly and
  flushes it when `provider.started` establishes the turn's frame sequence;
  terminal runs discard the buffer. A frame that arrives before `run.started`
  is still rejected because the run does not exist.

**Real sidecar test (not unit wiring):**
`apps/ade/packages/ade-shell/test/real-sidecar.test.ts` spawns the real
`runtime-host/dist/bin/sidecar.js`, loads the real E2E composition, configures
the deterministic provider, starts a task, and observes real `StreamFrame`s
through the A3 client while read projection, approval pause, single execute,
resume, and `run.completed` occur. The packaged `loop` scenario now **requires**
the renderer's live streaming DOM (`streaming.observed: true` and at least one
non-empty streamed text) before the durable completion clears it; this is a hard
check, not an informational record.

---

## 6. No provider configured

The normal build has no provider:

- composer and “Start run” are disabled; a visible
  `Provider not configured` notice explains that a run could never produce a
  response;
- `provider-status` reports `provider: not configured`;
- no `--provider` appears in sidecar argv, and no default endpoint, environment
  key, or credential fallback exists;
- the existing host-driven/manual command surface still works (manual conformance
  and tool tests do not need a provider).

`normal-build-check.json` records the normal package hashes and this behavior.
The normal composition rejects any `fake` provider configuration with
`PROVIDER_CONFIG_REQUIRED`.

---

## 7. E2E-only deterministic provider

- `packages/skeleton-composition/src/e2e-provider.ts` is a deterministic local
  `ProviderPort`: no network, no credential, no module-level state.
- `packages/skeleton-composition/build.mjs` builds two bundles from separate
  entries:
  - `dist/index.js` — normal, from `src/index.ts`; it never imports the E2E
    provider module, so it contains no deterministic provider implementation or
    factory reference at all;
  - `dist-e2e/index.js` — designated E2E, from `src/index.e2e.ts`, which
    installs the deterministic factory before exporting the same composition
    surface. The normal bundle's test rejects the E2E marker and
    `createE2eProviderFactory`.
- `scripts/stage-runtime.mjs --e2e` stages the E2E bundle; the normal staging
  path stages only the normal bundle. `manifest.json` records `variant`
  (`production` or `e2e`) and exact hashes.
- The E2E shell enables the provider only when built with `npm run build:e2e`
  **and** launched with `VIOLETTE_E2E=1`, `VIOLETTE_E2E_ROOT`, and
  `VIOLETTE_E2E_PROVIDER=deterministic` (env or `--violette-e2e-provider`). It is
  passed to the real sidecar as an explicit `--provider` JSON configuration.
- The provider uses the real sidecar-hosted `RuntimeCore`; there is no test
  runtime and no test storage root. `resources/test-resources/test-runtime` is
  not reintroduced.

---

## 8. Product-path substitute removed

Deleted from `apps/ade`:

- `src/node/e2e/model-loop.ts` (in-process composition/model loop);
- backend `runModelLoop` RPC method and loop review override;
- the direct `@violette/execution` import from the backend review path (a
  hash-verified local blob reader replaces `FileBlobStore`). The review helper
  package still imports execution's path/file helpers, but the backend loads no
  RuntimeCore or conversation loop and does not run the agent in-process; the
  review path is the only transitive use.

The normal UI talks only to the real sidecar through the A3 client. The E2E
surface's `runModelLoop` (when retained) now drives the actual rendered composer
and the actual sidecar: it fills the composer, clicks Send, waits for the read
projection and write proposal, clicks the rendered approval button, waits for
sidecar resume/completion, and opens the real A4 review diff.

Build-time separation: the real E2E modules live only under
`packages/ade-shell/e2e/`. The committed normal `src` contains a no-op
frontend contribution, a null E2E controller stub, and an `E2E_BUILD = false`
stub. `build-e2e` installs the E2E templates, builds, then restores the stubs;
`build-prod` deletes both app and extension `lib` output and compiles the stubs.
`electron-builder.yml` excludes the workspace extension package itself, which is
build-time input only. Result: **the normal app.asar contains no
`__violetteE2E`, no in-process model-loop module, and no deterministic provider
marker.** The E2E package contains the gated E2E surface but no in-process model
loop.

---

## 9. Packaged product-path evidence

The designated E2E package was built and exercised through
`window.__violetteE2E`:

- user prompt entered through the **actual composer**;
- prompt reached the **real sidecar** (`command.task.start`), which admitted the
  run and started the A1 driver;
- the model called `read`; the bounded projection was durably recorded and
  returned to the model before the write proposal;
- the model proposed `write`; the rendered UI approval button performed the
  existing decide + exactly one execute;
- the sidecar resumed the model and emitted the final
  `provider.message_completed` plus exactly one `run.completed`;
- Monaco opened the real A4 review (exact pre/post images, diff, pre-image ref,
  `content_hash`);
- every model-driven durable row in the run was delivered by the **sidecar PID**,
  never the Theia backend; no in-process RuntimeCore existed in the backend.

Unknown-outcome packaged coverage: **NOT_APPLICABLE**. The current A6 packaged
catalog contains no post-rename fault-injection case, so no E2E fault adapter is
manufactured. `REAL:INT-08` remains the real-runtime reconciliation evidence
(crash after rename → `tool.outcome_unknown` → reconciliation applies without a
rewrite). No packaged unknown-outcome case is claimed as passed.

---

## 10. Artifact / security alignment

Artifact profile now requires and hash-binds the actual staged files:

```
resources/runtime/runtime-host/dist/bin/sidecar.js
resources/runtime/skeleton-composition/dist/index.js
resources/runtime/manifest.json
```

The obsolete `resources/runtime/violette-runtime.js` requirement is removed. The
manifest is parsed and its `variant`, paths, SHA-256 and byte counts must match
the staged files. The resource/app.asar scans fail a test runtime, vendor
Polycode, fake-native/drivelist shims, an E2E control surface in a normal
package, or any in-process model-loop marker. Normal package evidence:

| Item | Value |
|---|---|
| Executable SHA-256 | `554713c43bfa3113f3f651b4e4544f942b298e68743e22a1a50f27eb511c0614` |
| `app.asar` SHA-256 | `6739607b7b27ba0890a3a28449a1c51c8f10ca24568278b8d82046fca1afe353` |
| Manifest SHA-256 | `b9895f79cc840d06f4ab37586598342a3aa8de7eab3f721c00a6f22a83433d8b` |
| Variant | `production` |
| Sidecar SHA-256 | `3ca1364c1b28e88b06008faf6c3a7e3baff107515f90599eadf6db4df7e147c7` |
| Composition SHA-256 | `b65dfeb04ef40fafaa9cdf4358d7941f260ddc8fbbca5e8ccca2b9c8c5e08cf2` |

This host built the normal package into the ignored
`dist-release-normalb` path because a prior `dist-release-normal` `app.asar` was
still locked; the production default paths are unchanged. The A6 packaged runs
select the E2E package explicitly with `VIOLETTE_PACKAGED_APP`, so no normal
executable is discovered. The final clean run's `SEC-PROFILE:artifact` entry
records the E2E package:

| Item | Value |
|---|---|
| Executable SHA-256 | `5db5a5e6435278fd004f357c57d0c80e910d4e5c4ecdf311e4cd2caa8aaeb887` |
| `app.asar` SHA-256 | `77a46ce12434af18ddb2ff20163f3db1a61c3379acb6010a9f8bc9c7e44c26fa` |
| Manifest SHA-256 | `076d3e6a50679aa83d3a2f19cfff87b0699b8d4e6d65a881825bba2c648059f9` |
| Variant | `e2e` |
| Sidecar SHA-256 | `3ca1364c1b28e88b06008faf6c3a7e3baff107515f90599eadf6db4df7e147c7` |
| Composition SHA-256 | `18b925b26d8c098999a2e408193933c4e4faec29d721a058173bded344aeae7e` |

The E2E artifact profile passes with 12,263 inspected `app.asar` entries and the
manifest hash-bound to the actual staged runtime files. The normal packaged
scenario independently passes its manifest, marker and test-runtime checks.

Security scans are the three explicit profiles from Verification Hardening:
runtime production (nine packages), shell production (`apps/ade`), and the
packaged artifact. Stale test-runtime allowances were removed; a test-runtime
path in shell source or a test-runtime artefact in a package is a hard finding.

---

## 11. Results — PASS / FAIL / NOT_RUN

### PASS

| Check | Result |
|---|---|
| Frozen main suite | **71/71** |
| Frozen adversarial suite | **30/30** |
| Real conformance (frozen 46 scenarios, real composition) | **46/46** |
| Baseline conformance | **46/46** |
| Real integration INT-01..INT-16 | **16/16** |
| Corrected INT-14 (paced real subscriber, BACKPRESSURE/resync) | PASS |
| Baseline integration | 15 PASS + INT-14 NOT_APPLICABLE (reference has no bounded queue) |
| Runtime-core unit/conformance | 27 tests PASS (including driver failure and cancel-replay tests) |
| Runtime-host unit + process e2e | 35 pass, 1 Electron-env skip, 0 fail |
| Client SDK | 9/9 |
| Skeleton composition tests | 14 pass, 1 Electron-env skip, 0 fail |
| Root A6 unit self-tests | 25/25 |
| Shell unit + real-sidecar tests | **31/31**, including real sidecar provider loop, streaming, cancellation, denial, and early-frame buffering |
| A6 packaged E2E catalog | **9/9** (E2E-01..E2E-09) |
| Packaged smoke scenarios (launch, loop, loop-cancel, approval, sequential, cancel, stale, restart, sidecar, race, replay, terminal, normal) | **143 checks, 143 pass** (streaming is a hard check) |
| Normal build: provider not configured, composer disabled, no E2E surface, clean artifact | PASS |
| Artifact security profile | PASS (hash-bound executable/app.asar/manifest/runtime files) |
| Full verification matrix | **149 PASS, 0 FAIL, 1 NOT_RUN, 1 NOT_APPLICABLE** |

### FAIL

None.

### NOT_RUN

| Item | Reason |
|---|---|
| `SEC-REAL-PROVIDER-SMOKE` | No external provider credentials/adapter; the deterministic local provider is the only model path exercised. Non-blocking. |
| Standard native-toolchain build / GitHub Actions CI | Not run in this task; explicitly not claimed. The production CI gate commit is supplied below for the external job. |

### NOT_APPLICABLE

| Item | Reason |
|---|---|
| Packaged unknown-outcome fault-injection case | No such case in the current A6 packaged catalog; INT-08 is the real-runtime evidence. |
| `BASE:INT-14` | The frozen reference server has no bounded subscriber queue (unchanged from Verification Hardening). |

---

## 12. Production CI gate

- **Production CI gate commit:** `70c23c9869942855cad62514b0ca325859d13871`
  (includes the packaged job's `build:e2e` step and `app.asar`/manifest hash
  binding, plus the runtime-core review fixes)
- **Source/tests/package inputs under test:**
  `70c23c9869942855cad62514b0ca325859d13871`
- **Clean full-matrix evidence:** run
  `fcabd219-1cee-4496-93a8-5925eca0eef1` (`dirty: false`)
- **Evidence files:** `artifacts/verification/manifest.json`,
  `artifacts/verification/security.json`,
  `apps/ade/evidence/shell-integration-2026-12-16T04-02-59-907Z.json`,
  `apps/ade/evidence/normal-build-check.json`

The standard-toolchain packaged CI job remains an external, gated run; this
document does not claim it executed here.

---

## 13. Reproduce

```bash
# one-time app install (this host uses the accepted Electron-45 addon cache)
cd apps/ade && npm ci --ignore-scripts
node node_modules/electron/install.js
# copy the accepted Electron-45 native addons if this host has no VS/SDK

# host verification
npm run build
npm run test:conformance          # 71 + 30
node --test "tests/dist/unit/*.test.js"
node --test "packages/skeleton-composition/test/*.test.mjs"
node packages/verification/dist/cli/verify.js --only integration --mode real --reporter human

# app unit tests (normal stubs)
cd apps/ade && npm run test:unit

# build/package + packaged scenarios
npm run build:e2e
node node_modules/electron-builder/out/cli/cli.js --win --dir --config electron-builder.yml
npm run test:packaged

# normal package (then remove it so A6 discovery sees one executable)
npm run build:prod
node node_modules/electron-builder/out/cli/cli.js --win --dir --config electron-builder.yml --config.directories.output=dist-release-normal
# run the normal scenario, record hashes, then remove dist-release-normal

# full matrix with the designated E2E package
VIOLETTE_PACKAGED_APP="<abs>/dist-release2/win-unpacked/Violette ADE.exe" \
VIOLETTE_REQUIRE_PACKAGED_APP=1 VIOLETTE_REQUIRE_ARTIFACT_SCAN=1 \
npm run verify
```
