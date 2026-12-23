# Runtime Composition — Real A1–A4 Integration

- **Status:** the six implementation tracks are merged and the **real runtime composition**
  exists and is exercised against the frozen contract kit. The Theia UI is **not**
  integrated in this task, and this document does **not** declare the walking skeleton
  complete.
- **Integration branch:** `integration/runtime-composition`
- **Frozen baseline:** `1185dda` (`contracts-v2.0.0`)
- **Merged baseline commit:** `28be7b9`
- **Contract pack:** `2.0.0` wire / `2.0` RPC / `2.0.0` Canon; pack erratum `2.0.1`
  ([ERRATA_2_0_1.md](../contracts/ERRATA_2_0_1.md))
- **Pinned toolchain:** Node `22.24.0`, npm `10.9.9`
- **Composition package:** `packages/skeleton-composition` (`@violette/skeleton-composition`)

This is evidence about the real A1–A4 composition. It is not evidence about a packaged
Theia app, an external model provider, or the still-open end-to-end product loop through
the shell.

---

## 1. What is composed

| Track | Package | Role in the composition |
|---|---|---|
| A1 | `@violette/runtime-core` | `RuntimeCore`: run admission, command ledger, agent loop, run/tool projection, task-scoped unresolved outcomes, crash recovery, Compile entry. |
| A2 | `@violette/canon`, `@violette/compile`, `@violette/blob-store` | `CanonStore` (lease, verify, repair, `attestSnapshot`, append), `PureCompiler`, content-addressed `BlobStore`. |
| A3 | `@violette/runtime-host` | `composeRuntime` open/shutdown order, `HostEventTransport`, JSON-RPC stdio sidecar, subscription pumps, framing. |
| A4 | `@violette/execution`, `@violette/review` | `ExecutionGateway`/`FileMutator`: path confinement, durable mutation protocol, post-rename ambiguity, reconciliation evidence, review data. |
| — | `@violette/skeleton-composition` | The only production wiring module. It adapts A2 to A3's open surface, implements the frozen `ToolGateway` over A1/A4, injects A2 snapshots and A4 evidence into A1, and exposes the A6 composition surface. |

No frozen reference fake is on the runtime path. The conformance kit is imported only by
the A6 entry for its `SimulatedCrash` class and target types; the production bundle
(`dist/index.js`) contains neither.

### 1.1 Composition exports

Production entry (`packages/skeleton-composition/dist/index.js`):

```ts
export function createRuntimeComposition(config: RuntimeHostConfig): RuntimeComposition;

export const COMPOSITION_NAME = "violette-skeleton-composition";
export const COMPOSITION_VERSION = "1";
export const COMPOSITION_PACKAGE_VERSION = "0.1.0";
export const COMPOSITION_PACKAGES: Readonly<Record<string, string>>;

// Integration/test surfaces, same artifact:
export function buildRuntimeComposition(options?): { composition; state; streams };
export function createFactoryState(options?): FactoryState;
export function makeFactories(state): CompositionFactories;
export function createRuntimeFactory(options): { create };
export function openCanon(options, deps): Promise<{ canon; controls }>;
export class RealCanon;              // A2 CanonPort + attestSnapshot/sizeMetric
export class RealToolGateway;        // frozen ToolGateway over A1/A4
export class CompositionAudit;       // one ordered Canon+execution audit
export class CompositionBlobs;       // A2 blobs behind A3/A4/A1 port shapes
export class StreamHub;              // ephemeral StreamFrame fan-out
export function assertProductionStorage(paths): void;
export class StorageLayoutError;
export function fixturePaths(dir): CompositionPaths;
```

Verification entry (`packages/skeleton-composition/dist/a6/index.js`), declared in
`package.json` as `violette.walkingSkeletonComposition`:

```ts
export function createComposition(input: { workspaceRoot: string }): SkeletonComposition;
export const realConformanceTarget: ConformanceTarget;   // name: violette-real-composition
export { createRuntimeComposition, COMPOSITION_NAME, COMPOSITION_VERSION, COMPOSITION_PACKAGES };
export default createComposition;
```

The A6 composition surface reports:

```json
{
  "compositionVersion": "1",
  "kind": "real",
  "name": "violette-skeleton-composition",
  "packages": {
    "@violette/skeleton-composition": "0.1.0",
    "@violette/contracts": "2.0.0",
    "@violette/runtime-core": "0.1.0",
    "@violette/canon": "2.0.0",
    "@violette/compile": "2.0.0",
    "@violette/blob-store": "2.0.0",
    "@violette/execution": "0.1.0",
    "@violette/review": "0.1.0",
    "@violette/runtime-host": "0.1.0"
  }
}
```

`createTarget()` returns a target with every frozen capability
(`crashInjection`, `retentionSimulation`, `canonCorruptionHook`, `fsAudit`, `symlinks`,
`canonRepair`, `agentLoop`). Its systems use the frozen kit's `<dir>/.violette` fixture
layout because frozen scenarios hard-code it; that is a verification fixture, not the
product layout.

---

## 2. Sidecar resource path and normative argv (for A5)

The sidecar is A3's binary, not a new one:

```
<packages/runtime-host>/dist/bin/sidecar.js
```

The composition module passed to it is:

```
<packages/skeleton-composition>/dist/index.js
```

Either path may be absolute or a `file:` URL. The sidecar dynamically imports the module
and calls `createRuntimeComposition(config)`. Both artifacts are plain JavaScript: the
frozen contracts source and A1–A4 code are compiled in. Nothing loads TypeScript source
and nothing relies on Node type stripping.

### 2.1 Normative invocation

```text
node <runtime-host>/dist/bin/sidecar.js \
  --storage-root <ABSOLUTE external storage root> \
  --canon-dir    <ABSOLUTE dir outside projectRoot> \
  --blob-dir     <ABSOLUTE dir outside projectRoot> \
  --project-root <ABSOLUTE project root> \
  --project <slug> --task <slug> [--branch main] \
  --composition <skeleton-composition>/dist/index.js \
  [--max-frame-bytes 1048576] \
  [--subscription-queue 512] \
  [--repair-decision <human decision id>] \
  [--unlock-decision <human decision id>] \
  [--provider <JSON>]
```

Packaged Electron uses the same argv with the Electron binary and
`ELECTRON_RUN_AS_NODE=1`:

```text
<electron.exe> <runtime-host>/dist/bin/sidecar.js ...same flags...
ELECTRON_RUN_AS_NODE=1
```

Flag semantics (A3 parser; all paths must be absolute):

| Flag | Required | Default / range |
|---|---|---|
| `--storage-root` | yes | absolute; no control characters |
| `--canon-dir` | no | `<storageRoot>/.violette/canon` — allowed only because the product validator still requires it outside `projectRoot` |
| `--blob-dir` | no | `<storageRoot>/.violette/blobs` |
| `--project-root` | no | `storageRoot`; must not contain Canon/blob storage |
| `--project`, `--task` | yes | slug `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}` |
| `--branch` | no | `main` |
| `--repair-decision`, `--unlock-decision` | no | non-empty human decision id; explicit startup control operations |
| `--provider` | no | JSON object, allowed keys only `providerId`, `model`, `transport`, `baseUrl`, `credential`, `maxOutputBytes`, `networkEnabled`. A credential is `{ "kind": "secret-ref", "handle": "..." }`; a raw key is rejected. No provider means no provider. |
| `--max-frame-bytes` | no | 1 MiB, `[1024, 16777216]` |
| `--subscription-queue` | no | 512, `[1, 65536]` per-subscriber bound |
| `--composition` | yes | module path/URL exporting `createRuntimeComposition` |

Unknown flags, duplicate flags, positional tokens, and raw credentials are rejected before
the runtime opens.

### 2.2 Lifetime rules A5 must implement

- **stdio EOF is the primary lifetime signal.** The sidecar exits `0` when stdin ends,
  drains in-flight work, ends subscriptions, and releases the Canon lease last. A
  parent-PID watchdog is an optional backstop, not a substitute.
- **A new sidecar must not start until the old process has exited.** Await the child
  `exit` event (and release of the lease) before spawning the replacement.
- **Drain stdout continuously, independently of UI rendering.** Attach a permanent reader
  before `initialize`. Never pause the Windows stdout pipe as flow control: measured on
  Windows 10.0.26300 / Node 22.24.0, a paused parent accepted **10,248,894 bytes** from a
  child with `writableLength === 0` and `writeQueueSize === 0`, so pausing neither applies
  backpressure nor protects memory.
- Do not use `apps/ade/test-runtime` as evidence; it is an A5 test stand-in.

---

## 3. Initialization and subscription behavior

1. Sidecar parses argv and imports the composition.
2. `composition.open(config)` runs before the server accepts work:
   Canon open/lease → verify → repair/tickets → `HostEventTransport` → blobs → compiler →
   tool gateway → `RuntimeCore` → `core.init()`.
3. `core.init()` appends, exactly once, in this order:
   `canon.lease_broken` (if a ticket exists) → `canon.repaired` (if a ticket exists) →
   `runtime.started` (first runtime) or `runtime.restarted` → crash recovery
   (`tool.aborted`, `tool.outcome_unknown`, hash-evidence `tool.reconciled`, `run.blocked`).
4. The server refuses to serve unless `transport.headSeq() >= 0` (a durable startup row
   exists).
5. RPC methods are the frozen set: `violette/initialize`, `violette/ping`,
   `violette/shutdown`, `violette/command`, `violette/subscribe`, `violette/unsubscribe`.
   `initialize` reports `contractVersion 2.0.0`, `protocolVersion 2.0`, scope, head seq,
   run state, and runtime identity.
6. `violette/command` validates the envelope at receipt, then dispatches the seven frozen
   command types. Rejections write no Canon row.
7. `violette/subscribe { afterSeq }` replays from Canon and then follows live events with
   strict seq continuity, duplicate suppression, and a bounded per-subscriber queue.
   Overflow produces `violette/subscription_failed` with `BACKPRESSURE` and
   `details.lastDeliveredSeq`; resync is `violette/subscribe { afterSeq: lastDeliveredSeq }`.
   The client SDK exposes this as `resync(subscription)`.

### 3.1 Ephemeral StreamFrames

StreamFrames use the existing notification method; this is an integration delivery
decision for an existing type, not a new durable schema:

```json
{
  "jsonrpc": "2.0",
  "method": "violette/event",
  "params": {
    "subscriptionId": null,
    "event": {
      "schemaVersion": "2.0.0",
      "frameId": "<uuid>",
      "streamId": "runId:providerId",
      "frameSeq": 1,
      "projectId": "violette-project",
      "taskId": "task-1",
      "runId": "<runId>",
      "timestamp": "RFC3339Z",
      "type": "provider.delta | provider.tool_call | tool.progress",
      "durable": false,
      "payload": { "text": "..." }
    }
  }
}
```

- No `seq`, no `canonRef`, no replay. Durable delivery is unchanged.
- Client: `SidecarClient.onStream(listener): () => void`; `isStreamFrame(value)` is
  exported. Durable subscriptions never see these frames.
- Bound: the server queues at most 256 ephemeral frames per runtime and drops on overflow;
  the durable `provider.message_completed` row remains the completion fallback.
- Producer today: the A6 system publishes provider deltas/tool-call frames from the agent
  loop. The sidecar has no agent-loop RPC method yet, so a running sidecar produces no
  StreamFrames until Shell Integration exposes or drives a provider turn (see §8).

---

## 4. Execute ownership

- **User-approved write/edit execution is host-driven:** `command.tool.decide` records the
  durable approval only; the mutation happens on the separate `command.tool.execute`.
  `RuntimeCore.decide` never executes.
- **Provider-originated reads may execute in the loop:** the gateway returns a read
  proposal already `approved` by policy (`approvedBy: "policy"`), and the agent loop
  executes it without a human gate.
- **Provider-originated writes stop at `awaiting_approval`** unless a host supplies an
  approval oracle to `runAgentLoop`; the sidecar does not expose such an oracle.
- **Exactly one mutation:** A1 absorbs a duplicate `commandId` before the gateway is
  reached; a second execute with the same commandId returns the recorded result with
  `replayed: true`; a new commandId after completion is refused with
  `TOOL_ALREADY_FINISHED`. `RealToolGateway` is the only writer of tool lifecycle events,
  and `ExecutionGateway.execute` is called once per admitted execute.
- **Thrown versus returned failures:** proposal/approval/scope/path rejections thrown
  before execution map to typed `VioletteError` and emit no tool event. Returned filesystem
  failures emit `tool.failed`. Post-rename ambiguity emits `tool.outcome_unknown` and the
  run becomes `blocked`; it is never downgraded to a no-side-effect failure.

---

## 5. Storage-root contract

`createRuntimeComposition` validates before anything opens:

- `storageRoot`, `canonDir`, `blobDir`, `projectRoot` are absolute;
- `canonDir` and `blobDir` are **outside** `projectRoot`;
- `storageRoot` is outside `projectRoot`;
- Canon and blob directories are different.

`<project>/.violette` is refused. The tool-confined project root therefore cannot reach
Canon frames, the writer lease, or content blobs through `read`/`write`/`edit`. The A6
target deliberately uses the frozen kit's `<dir>/.violette` fixture layout and is not the
product composition.

Recommended product layout (A5 supplies it): an application-data directory outside the
project, for example
`<userData>/runtime/<project-slug>/{canon,blobs}`, with `--project-root <opened project>`.

---

## 6. Canon control rows, snapshots, evidence, append uncertainty

- **Control records:** A2 opens, acquires the lease, verifies, and repairs. It does not
  append control rows. It exposes `takeLeaseBreak()` and `takeRepairTicket()`; the
  composition passes them as `controls`. A1 appends `canon.lease_broken`, then
  `canon.repaired`, then `runtime.started`/`runtime.restarted`, exactly once.
- **Shutdown:** A3 owns the order: core dispose → transport close → blob close → Canon
  close; the Canon lease is released last. `createSidecar` EOF/shutdown test asserts the
  lock file is gone after exit.
- **Snapshots:** A1 receives `snapshots.attestVerifiedSnapshot = () => RealCanon.attestSnapshot()`.
  A2's `attestSnapshot()` is a **one-read** attested snapshot (one file read + one verify
  scan), not `verify()` + `readAll()`. Compile fails closed with
  `COMPILE_UNVERIFIED_CANON` if no attested snapshot is available.
- **Evidence:** A1 receives A4's mutator as `evidence` (`hashExisting`, `tempPresent`,
  `cleanupTemp`). Automatic reconciliation happens only on an exact planned-post or base
  hash. Missing or third-party hashes are ambiguous and require a user decision.
- **REC-14:** reconciliation remains available for an `outcome_unknown` mutation while the
  task has unresolved outcomes, including a terminal owning run with no later run.
  `admitCommand` now admits that command narrowly; cancellation never clears the task set;
  the terminal run record is unchanged.
- **Append uncertainty:** `RealCanon.append` treats a non-`VioletteError` failure as possibly
  post-durable. It marks the writer degraded, refuses all later appends with
  `CANON_INTEGRITY`, and requires reopen/recovery. The injected post-frame audit-failure
  test proves exactly one frame is durable and no retry duplicates it.

### 6.1 Provider metadata ratification

A1 forwards the additive host-level `providerToolCallId` and computes `origin`
(`provider` when an id is present, `host` otherwise). They are **not** added to the frozen
TypeScript port or schemas. `RealToolGateway` persists both in `tool.proposed`.
Integration tests assert `origin: "provider"` / non-null id and `origin: "host"` / null.

---

## 7. Test results

Environment: Windows `10.0.26300 x64`, Node `22.24.0`, npm `10.9.9`. All commands ran from
the repository root on `integration/runtime-composition`.

### 7.1 PASS

| Check | Command | Result |
|---|---|---|
| Clean install | `npm run clean:install` | PASS; 43 packages; no engine failures |
| Typecheck | `npm run typecheck` | PASS; 14 workspaces |
| Build | `npm run build` | PASS; 14 workspaces |
| Frozen main suite | `npm run test:conformance` | **71/71** pass |
| Frozen adversarial suite | `npm run test:conformance` | **30/30** pass |
| Frozen 46 scenarios, **real composition** | `verify.js --only conformance --mode real` | **46/46** pass; 2 static checks pass |
| A6 unit self-tests | `npm run test:unit` | **21/21** pass |
| A1 runtime core | `npm test -w @violette/runtime-core` | 25/25 pass |
| A2 canon | `npm test -w @violette/canon` | 42 pass, 1 skipped, 0 fail |
| A2 compile | `npm test -w @violette/compile` | 24/24 pass |
| A2 blob store | `npm test -w @violette/blob-store` | 8/8 pass |
| A4 execution | `npm test -w @violette/execution` | 57 pass, 3 skipped (Windows symlink EPERM), 0 fail |
| A4 review | `npm test -w @violette/review` | 9/9 pass |
| A3 runtime host | `npm test -w @violette/runtime-host` | 35 pass, 1 skipped (Electron env absent), 0 fail |
| A3 client SDK | `npm test -w @violette/client-sdk` | 9/9 pass |
| Composition seam tests | `node --test "packages/skeleton-composition/test/*.test.mjs"` | **12/12** pass with `VIOLETTE_ELECTRON_BIN` set (11 pass + 1 skip without) |
| Electron embedded-Node sidecar | same, `VIOLETTE_ELECTRON_BIN=<electron 45.4.1>` | **PASS**; `ELECTRON_RUN_AS_NODE=1`, durable rows written |
| Real INT-01..INT-13, INT-15, INT-16 | `verify.js --only integration --mode real` | **15/16 PASS** (INT-14 below) |
| Frozen baseline INT-01..INT-16 | `verify.js --only integration` (auto) | 16/16 baseline PASS, including INT-12 |
| Post-rename ambiguity | INT-08 | PASS (reconciles `applied`, never rewrites) |
| Crash/torn-append repair | INT-06, INT-07, INT-09, INT-10, INT-13 | PASS |
| Lease fencing | INT-16 | PASS (`CANON_LOCKED`, no row) |
| Sidecar restart/seq continuity | INT-15 | PASS |
| Append uncertainty | composition test | PASS (degraded, one frame) |
| Provider metadata mapping | composition test | PASS |
| Exactly-one mutation after approval | composition test | PASS |
| Scripted model loop (read → projection → completion) | composition test + INT-01 | PASS |
| Second sequential run | INT-02 | PASS |
| No credential in argv | composition security test | PASS |
| No secret-like strings in durable events | composition security test | PASS |
| Storage layout refusal | composition test | PASS |

### 7.2 FAIL

| Check | Result | Owner | Analysis |
|---|---|---|---|
| `REAL:INT-14` — backpressure crossed the real pipe | **FAIL**: no `violette/subscription_failed`; `BACKPRESSURE` not observed | A3/A6 | The frozen probe calls `child.stdout.pause()` to model a slow consumer. On this Windows host the child still wrote **10,248,894 bytes** while the parent was paused, with `writableLength = 0`, `writeQueueSize = 0`; the parent buffered everything. No sidecar-side flow signal exists, so the pump never stalls and the transport queue (bound 16) never overflows. The bounded queue + `BACKPRESSURE` + resync **are** proven on the real A3 transport and A2 canon (composition test: bound 2, overflow, `lastDeliveredSeq: 2`, replay from 2 delivers seq 3). The pipe-level claim remains unproven; see §8.2. |
| `TRACEABILITY-REPORT` derived row | **FAIL** for `TRANS-10`, `RPC-7` | A6 | Derived from INT-14; it is not an independent product failure. |
| `SEC-NETWORK-EGRESS` | **FAIL**: 50 findings | A6 | All findings are in test fixtures (29) and the out-of-scope A5 Theia shell (21): provider HTTP tests, host-config tests that assert rejection, a purity test that asserts no network, and `@theia/*` imports in `apps/ade`. No production runtime source is flagged. The scan must exclude `**/test/**` and `apps/**` (or allowlist the A5 shell); it currently classifies them as production. |
| `SEC-NO-SHIMS` | **FAIL**: 9 findings | A5/A6 | `apps/ade` test-runtime/reference imports. A5 is explicitly out of this task's runtime evidence; the scan scope must not treat the shell's test stand-in as production. |

### 7.3 NOT_RUN

| Check | Reason | Owner |
|---|---|---|
| `REAL:E2E-01` … `REAL:E2E-08`, `E2E-PACKAGED-APP` | No packaged Windows executable exists. The Theia UI was not integrated in this task, and no packaged-UI success is claimed. | A5, A6 |
| `SEC-REAL-PROVIDER-SMOKE` | No external model provider was configured or contacted; the scripted provider is the only model path exercised. Non-blocking, and no external-provider claim is made. | A1, A5, A6 |
| GitHub Actions workflow execution | Not executed from this worktree; no green-CI claim. | A6 |

**Full-matrix summary at the recorded run:** 135 PASS, 4 FAIL, 10 NOT_RUN (9 blocking),
1 NOT_APPLICABLE. Full `--strict` is expected to fail until the packaged E2E and the two
A6-scope items are resolved; that is honest, not a green-by-omission.

---

## 8. Remaining work

### 8.1 Shell Integration (A5)

1. **Replace the current adapter argv.** `apps/ade/.../client-sdk-adapter.ts` spawns
   `--dir ...` with no `--composition`; that does not match the real sidecar. Use §2.1
   exactly, with an external storage root outside the opened project.
2. **Use this composition resource path:** `packages/skeleton-composition/dist/index.js`.
   Use the A3 sidecar binary at `packages/runtime-host/dist/bin/sidecar.js`. In a packaged
   app, ship both `dist` trees and spawn with the packaged Electron binary plus
   `ELECTRON_RUN_AS_NODE=1`.
3. **Lifecycle:** await child exit before restart; release/reacquire the lease on that
   order; keep a permanent stdout reader independent of UI rendering; never pause stdout.
4. **Commands:** `decide` then `execute` for user-approved mutations. Render
   `tool.outcome_unknown` as a blocking reconciliation decision; call
   `command.tool.reconcile` with an explicit `decisionId`.
5. **Streaming:** call `SidecarClient.onStream(listener)` for ephemeral frames; keep
   durable UI state driven by `subscribe(afterSeq)` only. On `BACKPRESSURE`, call
   `resync(subscription)`.
6. **Provider:** do not pass `--provider` by default. If enabled, pass only a
   `secret-ref` credential handle; never place a raw key in argv, env, events, or logs.
7. **Do not** use `apps/ade/test-runtime` as evidence, and do not claim packaged UI
   success until the A6 E2E cases pass.

### 8.2 Verification (A6)

1. **INT-14 premise.** The frozen probe's `child.stdout.pause()` does not apply
   backpressure on Windows Node 22.24.0 (measured above). Add a harness that creates real
   sink pressure (for example a bounded writer/transport fixture or an OS-level read
   stop), or prove the transport-level `BACKPRESSURE`/resync separately and stop claiming
   the pipe. Do not weaken the assertion to manufacture a pass.
2. **Static security scan scope.** Exclude `**/test/**` and `apps/**` (or allowlist the
   A5 shell) from the production egress scan; otherwise every real test fixture and the
   out-of-scope Theia shell is reported as a runtime egress finding.
3. **Traceability.** `REC-14` is now closable by the real `INT-12` (`closes: ["REC-14"]`)
   and the report should show it verified. Keep `RPC-7`/`TRANS-10` partial until INT-14
   can fail honestly.
4. **Packaged E2E.** All eight E2E cases remain NOT_RUN until A5 wires the real sidecar;
   run them only against a packaged app that uses this composition.
5. **Expected counts.** The frozen main suite remains 71, adversarial 30, scenarios 46,
   A6 unit self-tests 21. Adjust only for real changes, never to hide a failure.

### 8.3 Optional A3 follow-up

The sidecar has no RPC entry that drives a provider turn, so a live sidecar cannot yet
produce StreamFrames. Exposing an agent-loop/turn method (or letting the host drive
turns) is a wire-surface decision, not something this task may invent. Until then the
client `onStream` path and server delivery are implemented and tested with synthetic and
A6-produced frames.

---

## 9. Failures routed to implementation owners

| Owner | Required action |
|---|---|
| **A1** | None from the real composition. All A1 conformance, integration, crash, REC-14, ledger, and loop cases pass. |
| **A2** | None. Canon verify/repair/lease/snapshot/size/append and Compile pass; the one skipped canon test is an environment-gated Electron smoke. |
| **A3** | No runtime failure. The sidecar/transport/client pass restart, fencing, EOF, subscription, and notification tests. Optional: add a provider-turn entry point; consider surfacing sink pressure more explicitly. |
| **A4** | None. Execution, review, mutation order, ambiguity, reconciliation evidence, and path safety pass; the only skips are Windows symlink EPERM capability skips. |
| **A5** | Fix the spawn argv/paths, lifecycle, and stdout draining as in §8.1; keep the test runtime out of evidence. |
| **A6** | Fix the INT-14 probe premise and the static scan scope as in §8.2; do not edit assertions to force PASS. |

---

## 10. Delivery commit

The exact commit Shell Integration must use is reported in the final session message and
is the tip of `integration/runtime-composition` after this document and the evidence are
committed. The merged baseline it builds on is `28be7b9`.
