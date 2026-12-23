# Verification hardening

Status: **complete** for the runtime-composition baseline `cf239fa`, on branch
`task/verification-hardening`.

This task changed verification tooling only. No runtime production package,
`apps/ade`, frozen contract, schema, vendor tree, or spike was modified, and no
assertion was weakened to manufacture a pass.

| Evidence | Value |
|---|---|
| Full run | `run.id` in `artifacts/verification/manifest.json` (`npm run verify`, all layers) |
| Manifest | `artifacts/verification/manifest.json` |
| Commit under test | `run.gitHead`; the evidence run was clean (`run.dirty: false`) |
| Result | **139 PASS, 0 FAIL, 12 NOT_RUN (0 blocking), 1 NOT_APPLICABLE** |

---

## 1. What was wrong with the old INT-14

The old probe modelled a slow subscriber by calling `child.stdout.pause()` in
the parent, firing 600 commands, waiting, and then resuming. It assumed that a
paused parent reader stops the child from writing to the stdio pipe, so the
sidecar's bounded subscriber queue would overflow.

That premise is invalid for the declared Windows runtime. The baseline run
measured the child writing **10,248,894 bytes** while the parent was paused,
with `writableLength = 0` and `writeQueueSize = 0`; the parent's stream buffered
everything. There is no sidecar-side flow signal from a paused reader on this
platform, so the pump never stalls and the transport queue never overflows. On
some Windows Node builds pausing the reader instead freezes the child's event
loop, which would stop the producer entirely. Either way, the probe could not
prove backpressure, and it could accept a large amount of data while "paused".

The observable result was `REAL:INT-14` FAIL with
`no violette/subscription_failed notification arrived`, plus a derived
`TRACEABILITY-REPORT` FAIL for `TRANS-10`/`RPC-7`. That was a harness premise
failure, not a runtime failure. It is now fixed rather than converted to
NOT_APPLICABLE or bare-resynced.

## 2. The corrected INT-14

`tests/integration/pipe.ts` + `probeSubscriberBackpressure()` in
`packages/verification/src/pipe-client.ts` now prove the contract with a real
slow subscriber while the OS pipe is drained continuously:

1. The real A3 sidecar binary (`packages/runtime-host/dist/bin/sidecar.js`) is
   spawned from the real composition's own `createSidecar()` argv: storage
   roots, scope, frame cap and `--subscription-queue 8`.
2. Only the `--composition` argument is replaced, with
   `tests/dist/support/paced-subscriber-composition.js`. That module is a
   documented **test-only pacing adapter**: it loads the exact production
   module named by the unmodified spawn spec (`VIOLETTE_TEST_REAL_COMPOSITION`),
   opens it unchanged, and delays the host-visible `transport.subscribe()`
   pull by 20 ms per event. Appends, Canon persistence, the runtime core, tool
   gateway, JSON-RPC server, framing and the stdio pipe are the production
   ones. The case asserts the adapter loaded
   `packages/skeleton-composition/dist/index.js` (the production entry), not a
   fake.
3. The parent drains stdout for the entire test and has no pause API. The
   client instruments `stdout.pause` and samples `isPaused()` every 20 ms; the
   case fails on any pause.
4. After the replay head is consumed and the subscription is proven healthy,
   240 durable session notes are written to the pipe concurrently. The paced
   subscriber pulls far slower than the appends commit, so the **real**
   `HostEventTransport` bounded queue (bound 8) overflows.
5. The sidecar writes a typed `violette/subscription_failed` over the real pipe:
   `BACKPRESSURE`, `lastDeliveredSeq = 13`, `maxQueuedEvents = 8`.
6. The first subscription rendered seq `0..13` exactly once, contiguously. It
   rendered nothing past `lastDeliveredSeq`.
7. The case resynchronizes with `subscribe(13)`; the first replayed seq is `14`
   and the tail replays contiguously through the durable head `724`.
8. Merged transcript: **725 rows, seq 0..724, 0 gaps, 0 duplicate event ids,
   240/240 generated notes observed exactly once**.
9. `osPipePauseCount = 0`, `osPipePausedObserved = false`, and
   `osWriteBackpressure = "NOT_CLAIMED"` are recorded in the case log.

Measured evidence from the verified run:

```json
{
  "failureCode": "BACKPRESSURE",
  "failureMessage": "subscriber queue overflowed; resynchronize with subscribe(afterSeq)",
  "failureRetryable": false,
  "lastDeliveredSeq": 13,
  "queueBound": 8,
  "pacingMs": 20,
  "generatedNotes": 240,
  "notesObserved": 240,
  "firstSubscription": { "firstSeq": 0, "lastSeq": 13, "eventCount": 14 },
  "resync": { "afterSeq": 13, "firstSeq": 14, "lastSeq": 724, "eventCount": 711 },
  "durableEvents": 725,
  "mergedEvents": 725,
  "gapCount": 0,
  "duplicateEventIds": 0,
  "realCompositionModule": "<workspace>\\packages\\skeleton-composition\\dist\\index.js",
  "pacedCompositionModule": "<workspace>\\tests\\dist\\support\\paced-subscriber-composition.js",
  "osPipePauseCount": 0,
  "osPipePausedObserved": false,
  "osWriteBackpressure": "NOT_CLAIMED"
}
```

### Capability meaning

`capabilities.backpressureOverPipe` now means precisely: **bounded subscription
backpressure is observed over the real stdio pipe** — the real durable queue
overflows for a slow subscriber, a typed `BACKPRESSURE` carrying the accurate
last delivered seq crosses the pipe, and `subscribe(lastDeliveredSeq)` replays
the remainder without a gap or duplicate.

It does **not** mean OS-level stdio write backpressure (a blocked parent reader
stalling the child's writes). That is not observable with this harness on
Windows Node 22.24.0 and is recorded as `NOT_CLAIMED`. The type documentation
in `packages/verification/src/types.ts` states the same.

### What the corrected test proves

- The real sidecar pump honors the real bounded subscriber queue.
- A genuinely slow subscriber (paced pull), with the pipe fully drained, makes
  that queue overflow.
- `BACKPRESSURE` and an accurate `lastDeliveredSeq` cross the real pipe.
- `subscribe(lastDeliveredSeq)` replays every durable event exactly once,
  contiguously, with no gap and no duplicate rendering.
- The OS reader was never paused during the proof.

### What it does not prove

- OS-level write backpressure or pipe-capacity behavior (`NOT_CLAIMED`).
- That a blocked parent reader cannot lose or buffer data; that premise is
  deliberately removed.
- Multi-connection stdio (RPC-8 / L4 is out of scope).
- Production shell behavior: `apps/ade` was not modified, and packaged E2E is
  still NOT_RUN until Shell Integration.
- The adapter's pacing is test-only; production has no equivalent switch and
  no environment read.

The frozen reference composition still reports this capability as `false`; its
INT-14 row is `NOT_APPLICABLE` with a stated reason and is never real evidence.
No assertion was removed: `closes: ["RPC-7"]` remains, and the traceability
report now derives `RPC-7: verified by INT-14`.

## 3. Security scan profiles

The old scan treated every non-frozen workspace plus `apps/**` as production.
It reported 50 findings: 29 in package test fixtures (provider HTTP tests,
host-config rejection tests, purity tests) and 21 in the out-of-scope A5 Theia
shell. It also let the old test runtime look like production. Checks are not
disabled; scope is now explicit.

`packages/verification/src/security.ts` emits four independent results and
writes every exclusion and allowance to `artifacts/verification/security.json`.

### Runtime production profile

Scanned: `runtime-core`, `canon`, `compile`, `blob-store`, `runtime-host`,
`client-sdk`, `execution`, `review`, `skeleton-composition` — **95 source
files, 31 documented exclusions, 8 classified allowances, 0 findings**.

Checks per scanned line:

- no network import/call or non-loopback endpoint (undeclared egress);
- no credential-shaped `process.env` read;
- no `child_process` import, `shell: true`, dynamic launch, or `eval`;
- no Theia/vendor-Polycode import;
- no `@violette/conformance`, `@violette/verification`, or reference-fake import
  on a runtime path;
- no `Module._load` patch, gate prebuilt fallback, fake native binary, or
  drivelist shim marker;
- no checked-in native binary.

Exclusions (recorded by path and reason in `security.json`): each package's
`dist`, `test`, `node_modules`, and generated `package-lock.json`; and
`skeleton-composition/src/a6` (the A6 conformance adapter is a separate package
export, not reachable from the runtime entry). The lockfile exclusion is
explicit because registry `resolved` URLs are dependency metadata, not
production egress.

The eight allowances are package build scripts (`build.mjs`,
`scripts/build.mjs`) that invoke the local compiler/bundler; they are never
packaged, and every launch line is recorded rather than excluded.

### Shell production profile

Scanned `apps/ade` — **31 files, 3 documented exclusions, 102 allowances by
explicit rule, 0 findings**.

The profile distinguishes, with recorded rules rather than a blanket allowlist:

| Class | Rule | Count |
|---|---|---|
| Theia backend/renderer framework imports | `theia-framework` | 27 |
| Electron main-process host import | `electron-host` | 1 |
| Declared Theia/Electron native addons (rebuilt from source) | `native-addon-declaration` | 18 |
| Explicit process launches (`shell: false`, fixed argv) | `explicit-process-launch` | 14 |
| E2E-only control switches (`VIOLETTE_TEST_*`, `VIOLETTE_E2E`) | `e2e-control-surface` | 5 |
| Absolute-only `VIOLETTE_RUNTIME_SIDECAR` override | `explicit-sidecar-override` | 3 |
| E2E-only test runtime resource references | `e2e-only-resource` / `e2e-harness` / `e2e-only-runtime-double` | 11 |
| Comments declaring a prohibited mechanism absent | `declaration-comment` | 13 |
| Gate-guard script's own marker table | `gate-guard-marker-table` | 6 |
| Explicit Electron headers URL in native rebuild | `native-toolchain-download` | 1 |
| No-prebuilt/no-rebuild packaging policy | `no-prebuilt-policy` | 3 |

Exclusions: `apps/ade/packages/ade-shell/test`, `apps/ade/evidence`,
`apps/ade/package-lock.json` — all with reasons.

The required distinctions are explicit in the result, not implicit in a
blanket allowlist:

- **Theia backend/loopback and renderer access:** renderer/backend messaging is
  imported from Theia (`@theia/core/.../ws-connection-source`, messaging
  proxies); the shell source contains no literal `fetch`/`WebSocket` call and
  no non-loopback endpoint. A non-loopback URL in shell source is a hard
  finding; the only exception is the documented Electron headers URL in the
  native rebuild script, recorded as `native-toolchain-download`.
- **Explicit provider networking:** the shell performs none. Provider identity,
  model, `baseUrl`, `SecretRef` and `networkEnabled` travel as explicit sidecar
  argv; any shell-side provider egress would be flagged as an undeclared
  endpoint.
- **Runtime resources:** the packaged runtime resource is checked by the
  artifact profile (`resources/runtime/violette-runtime.js`); the source profile
  records the absolute-only `VIOLETTE_RUNTIME_SIDECAR` override.
- **E2E-only surfaces and fixtures:** the `test-runtime` double, the packaged
  smoke driver, `VIOLETTE_TEST_*`/`VIOLETTE_E2E` switches and the
  `test-resources/test-runtime` packaging entry are each recorded by rule; a
  `test-runtime` path referenced from `ade-shell/src` is a hard finding.
- **Native addon provenance:** `drivelist`, `native-keymap`, `keytar`,
  `node-pty` and `@theia/ffmpeg` are declared Theia/Electron dependencies,
  rebuilt from source by `prepare:native` with an explicit Electron headers
  URL; no `Module._load` patch, fake binary or prebuilt fallback is accepted.

Still hard failures in the shell profile: credential env reads, `shell: true`,
non-loopback endpoints outside the documented native-toolchain download,
reference/vendor imports, shim markers outside comments/guard tables, and any
`test-runtime` path reference from `apps/ade/packages/ade-shell/src`.

### Artifact profile

`SEC-PROFILE:artifact` is **NOT_RUN** in this run: no packaged Windows artifact
exists. That is reported, not papered over. When a package exists it:

- binds its result to the executable SHA-256 and `app.asar` SHA-256;
- scans the resource tree for `test-resources`/`test-runtime` and fails the
  normal production package if the old test runtime is present;
- parses the `app.asar` file table (without extracting payloads) and fails
  `test-runtime`, vendor Polycode, fake-native, or drivelist-shim entries;
- requires a production runtime resource (`resources/runtime/...`) for PASS;
- fails closed (NOT_RUN) if the asar header cannot be parsed.

`VIOLETTE_REQUIRE_ARTIFACT_SCAN=1` makes absence blocking; the final packaged CI
job sets it. A source-only scan is never claimed as proof of the artifact.

## 4. E2E metadata alignment

- `writerPid` is **not** required inside stored Canon events and is not a
  stored field. It remains optional test-delivery metadata on the shell's
  `runtime().events` projection. E2E-02 and E2E-04 only validate it when it is
  present.
- `readStoredCanonRows()` reads the branch transcript directly. E2E-08 now uses
  it as authority: contiguous seq from 0, projection identity equal to stored
  rows, no writer-pid field in any stored envelope or payload, Canon hash
  unchanged while the writer is dead, and seq continuing exactly after the
  recovered sidecar appends `runtime.restarted`.
- E2E-09 requires a packaged **composer-driven** model/tool flow: the composer,
  not the test, drives a provider turn to a tool proposal; the test approves
  and executes it and requires durable `provider.message_completed`,
  `tool.proposed` and `tool.finished` rows.
- A missing E2E control surface is a **FAIL** with an A5 reason, never a skip.
  The absence of a packaged app is `NOT_RUN`; it becomes blocking only when
  `VIOLETTE_REQUIRE_PACKAGED_APP=1` (the final packaged job).
- E2E-02 and the artifact profile both reject the old test runtime in the
  normal production package (`resources/test-resources/test-runtime`).

## 5. Real verification results

Command: `npm run verify` (all layers; `run.mode: auto`, so baseline and real
results stay separate entries). Toolchain: Node `22.24.0`, npm `10.9.9`.

| Layer | Result |
|---|---|
| Frozen main suite | 71/71 PASS |
| Frozen adversarial suite | 30/30 PASS |
| Real conformance (46 scenarios) | **46/46 PASS** |
| Baseline conformance | 46/46 PASS |
| Real integration INT-01..INT-16 | **16/16 PASS** (INT-12 and corrected INT-14 included) |
| Baseline integration | 15 PASS + INT-14 NOT_APPLICABLE (reference has no bounded queue) |
| Runtime security profiles | 2 PASS (runtime-production, shell-production); artifact NOT_RUN (no package) |
| Secret hygiene | PASS |
| Traceability | PASS — 153 rows, 103 verified by real evidence, 0 failed |
| Performance | 4 baseline + 4 real measurements (no budgets) |
| Packaged E2E | 10 NOT_RUN (no packaged app; Shell Integration not merged) |
| Real-provider smoke | NOT_RUN (no external credentials/adapter) |
| Electron embedded-Node (separate package tests) | 3/3 PASS with Electron 45.4.1 |

The A6 CLI does not run package tests, so the Electron embedded-Node smokes
were run separately from the same clean tree with `VIOLETTE_ELECTRON_BIN`
pointing at an Electron 45.4.1 binary (fetched through npx; not added to the
repo): `packages/skeleton-composition/test/electron.test.mjs` (the real
sidecar reports Electron 45.x and writes durable rows under
`ELECTRON_RUN_AS_NODE=1`), `packages/runtime-host/test/e2e/electron-node.test.ts`,
and `packages/canon/test/electron-node.test.ts` — all pass.

The two old failure sources are gone: no FAIL from the INT-14 premise, and no
FAIL from scanning test fixtures or the shell as production. The remaining
12 NOT_RUN entries are the ten packaged E2E rows, the artifact profile, and the
optional real-provider smoke; none is blocking in this run.

## 6. CI preparation

`.github/workflows/walking-skeleton-verification.yml`:

- The verify job runs the corrected real integration suite explicitly
  (`--only integration --mode real`) and uploads its manifest, then runs
  conformance/security/performance with the existing strict-on-protected-branch
  policy. With the corrected INT-14 the real suite passes; with no packaged app
  the E2E rows are non-blocking NOT_RUN, so a strict release run is green.
- The packaged job is **prepared but gated**:
  `workflow_dispatch.run_packaged=true` only. It is not executed or claimed
  before the Shell Integration commit. It performs a clean install, verifies
  the pinned MSVC/SDK and Node toolchain, rejects prebuilt/gate variables,
  removes prior build outputs, rebuilds native addons from source with
  `prepare:native`, builds the production Electron target, produces an
  unsigned `win-unpacked` package, asserts it is unsigned and gate-hack-free,
  writes `packaged-artifact.json` bound to the commit and executable SHA-256,
  then runs real packaged E2E with `VIOLETTE_REQUIRE_PACKAGED_APP=1` and
  `VIOLETTE_REQUIRE_ARTIFACT_SCAN=1`. Evidence and the unsigned package are
  uploaded as artifacts.
- Do not enable or claim that job until Shell Integration is merged.

## 7. Remaining work after Shell Integration

1. A5 must publish the documented window control surface
   (`__violetteE2E`); without it every packaged case FAILS.
2. The packaged app must contain the real composed runtime resource and must
   not ship `test-resources/test-runtime`. E2E-02 and the artifact profile
   enforce this.
3. E2E-09 must pass: the composer drives a real provider turn to a tool
   proposal and the tool executes.
4. Run the gated packaged job; record the executable/app.asar hashes in
   `artifacts/verification/packaged/packaged-artifact.json` and the manifest.
5. Until then, the packaged UI cases remain NOT_RUN and the artifact profile
   remains NOT_RUN. Neither is a pass.

## 8. Reproduce

```powershell
npm run clean:install
npm run typecheck
npm run build
npm run test:conformance      # frozen 71 + 30
npm run test:unit             # A6 self-tests, 25
node packages/verification/dist/cli/verify.js --only integration --mode real --reporter human
npm run verify                # all layers, baseline + real, writes artifacts/verification

# Electron embedded-Node smokes (separate package tests; Electron 45.4.1)
$env:VIOLETTE_ELECTRON_BIN = "<electron>/dist/electron.exe"
node --test packages/skeleton-composition/test/electron.test.mjs
node --test packages/runtime-host/test/e2e/electron-node.test.ts
node --test packages/canon/test/electron-node.test.ts
```

The security profiles are also written to
`artifacts/verification/security.json`; exclusions and allowances are recorded
there with paths and reasons.
