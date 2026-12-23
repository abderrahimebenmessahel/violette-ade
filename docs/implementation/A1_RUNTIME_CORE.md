# A1 — RuntimeCore implementation report

- **Owner:** A1 (Violette ADE Runtime Core)
- **Branch / worktree:** `agent/a1-runtime-core`
- **Baseline:** `contracts-v2.0.0` (`1185ddae75b41862954d04aceeb2e302698ec850`)
- **Owned paths:** `packages/runtime-core/**`, `docs/implementation/A1_RUNTIME_CORE.md`
- **Frozen paths touched:** none. `packages/contracts`, `packages/conformance`,
  `packages/conformance-adversarial`, `docs/contracts`, `vendor`, `spikes`, root/CI
  files are unchanged. (`packages/conformance/node_modules` was installed locally
  with `npm ci` so its TypeScript package can resolve `@violette/contracts`; that
  directory is gitignored.)

## 1. Implemented behavior

`createRuntimeCore(options)` builds a production runtime kernel with no global
mutable state and no Theia / Node-RPC / Electron / Polycode imports.

| Area | Behavior |
|---|---|
| Composition | All external capabilities are injected: `canon` (read/verify), `transport` (persist-then-publish append), `compile` (pure CompilePort), `tools` (frozen ToolGateway), `blobs`, `snapshots` (attested snapshot source), `evidence` (optional file-state evidence), `now`, `newId`, `platform`, `nodeVersion`, `pid`, `provider`/`secrets`, `controls`. |
| Command handling | One actor lock per core. State is re-read inside the lock and transitions are validated **before** the durable append (CMD-1..3). `command.received` is durable before handlers; `command.completed` follows; duplicate `commandId` returns the recorded/reconstructed result with `replayed: true` and no second side effect (TOOL-7, TRANS-9). |
| Run lifecycle | `runId`-keyed run records, sequential runs, one active run, immutable terminal records (RUN-1, RUN-3, RUN-3a). `completeRun()` refuses blocked/unresolved runs and turns in flight (RUN-2, RUN-8, TRANS-11). |
| Cancellation | `command.run.cancel` aborts the provider `AbortSignal` before the first await, then durably records the request, cancels pending tools, and emits exactly one terminal run event. Races with provider completion resolve to exactly one terminal event and never `INTERNAL_ERROR` (RUN-5, RUN-6, CAN-7/8). Late provider completions after an abort never become `provider.message_completed` (PROV-2). |
| Task-scoped safety | Unresolved mutating outcomes are task-scoped: they survive cancel, block new runs at start, keep reads/cancel/audit/reconcile available, and are mandatory in Compile (RUN-7/8/11/13/14, REC-15). |
| Recovery | Startup replays durable rows, appends `canon.lease_broken` then `canon.repaired` then `runtime.started`/`restarted`, then: crashed read → `tool.aborted(crashed_during_read)`; crashed mutation → `tool.outcome_unknown` + `run.blocked`; interrupted receipts completed as failed/unknown; decisive hash evidence → `tool.reconciled(hash_evidence)` + `run.unblocked`; blocked-with-zero repaired (REC-1..13). Hash evidence needs the injected `evidence` source; without it the runtime fails closed and requires a user decision. |
| REC-14 | `reconcile` is admitted for any `outcome_unknown` tool regardless of the active run's state, so a **terminal** run's tool can still be reconciled and the next run observes it. Covered by a dedicated test (`unresolved mutation survives cancel and reconciliation stays available (REC-14)`). |
| Agent loop | One turn in flight and one outstanding tool per run (RUN-10). Provider requests carry the frozen tool definitions (PROV-6). A `tool_call` frame becomes a durable proposal with a fresh runtime `toolCallId` and the provider id as metadata (PROV-7, TOOL-12). `read` is policy-approved, `write`/`edit` need the host oracle (TOOL-9, AGENT-2). Loop ends on completion, cancellation, failure, declined approval, or `maxToolIterations` (AGENT-1..4). Aborted turns never execute (AGENT-4). |
| Projections | Tool results are redacted, capped at 4 KiB on a UTF-8 boundary, and fed back as `role: "tool"` messages. Canon stores only hashes, byte counts, truncation, redaction kinds, and a content-free summary (`tool.result_projected`), never the projection content (AGENT-5, SEC-8). |
| Providers | `ScriptedProvider` (deterministic, offline, gated, abort-aware) and `OpenAICompatibleProvider` (streaming chat-completions with tool calling). Explicit `baseUrl`, `model`, `SecretRef`, and `networkEnabled` are mandatory; no default endpoint or environment credential. Secrets are resolved per request through the injected boundary and never serialized. Abort propagates through fetch, SSE parsing, tool-call parsing, and error handling. Malformed/truncated tool arguments become typed error frames, never execution. |
| Compile | `compile()` asks the injected `snapshots` source for a verified snapshot, validates branch scope, supplies **all** task-scoped unresolved outcomes, and calls the pure `CompilePort`. It never appends, initializes storage, reads Canon files, generates attestations, or selects rows (CMP-1, CMP-7a, CMP-14, REC-11). Without a snapshot source it fails closed with `COMPILE_UNVERIFIED_CANON`. |

## 2. Public API and composition

Package `@violette/runtime-core` (ESM, `dist/index.js` + declarations):

```ts
import { createRuntimeCore } from "@violette/runtime-core";

const core = createRuntimeCore({
  scope: { projectId, taskId, branchId },
  canon,                 // A2 CanonPort (read/verify; host closes it)
  transport,             // A3 EventTransport (append = fsync then publish)
  blobs,                 // A4 BlobStorePort.read(ref) -> bytes | null
  compile,               // A2 pure CompilePort
  tools,                 // A4 ToolGateway
  controls,              // from A2 openCanon: leaseBreak, repair ticket
  provider,              // { config, networkEnabled } | null
  secrets,               // { resolve(secretRef) } | null
  now, newId, platform, nodeVersion, pid,
  snapshots,             // A2 attested snapshot source (required for compile)
  evidence,              // A4 file-state evidence (optional, enables hash reconcile)
});
const startup = await core.init();   // replay + controls + startup + recovery
```

Methods: `init`, `startTask`, `cancel`, `completeRun`, `propose`, `decide`,
`execute`, `reconcile`, `appendSessionSummary`, `compile`, `startTurn`,
`runAgentLoop(provider?, options?)`, `createProvider()`, `subscribe(afterSeq)`,
`events()`, `verifyCanon()`, `headSeq()`, `runState()`, `runId()`, `toolState()`,
`unresolvedToolCallIds()`, `streamFrames()`, `dispose()`.

`options` is structurally identical to A3's
`packages/runtime-host/src/composition/types.ts` `RuntimeCoreOptions` (restated
in `src/types.ts`; no cross-package import). `snapshots` and `evidence` are A1
extensions A3 must add.

`dispose()` never closes Canon or the transport; the host closes blobs, then
transport, then Canon (lease last).

## 3. Tests and results

Reproduction (offline, no paid API, no global installs):

```sh
cd packages/runtime-core
npm ci            # pinned deps (esbuild 0.25.12, typescript 5.8.3, @types/node 22.20.8)
npm test          # npm run build && npm run typecheck && node --test
```

Executed on Node 26.13.1 (the only runtime installed here). Production target
is Node >= 22.24.0: the package compiles to plain ESM JavaScript and does not
rely on Node type stripping.

| Suite | Result |
|---|---|
| `test/runtime.test.ts` | 8 passed — sequential runs/replay, cancel-at-completion race, one turn/one tool, REC-14, old-run isolation, crashed read, duplicate delivery, Compile unresolved propagation |
| `test/agent-loop.test.ts` | 6 passed — full model→read→projection→write→approval→completion loop, approval gate, bounded/redacted projection, iteration limit, aborted turn, provider failure |
| `test/provider-http.test.ts` | 9 passed — local `node:http` mock: streaming, request shape/no secret echo, chunked tool call, malformed + truncated tool args, malformed SSE, abort, output cap, explicit config |
| `test/dist-smoke.test.mjs` | 1 passed — plain-JS test importing only `dist/index.js`; the compiled bundle runs with **no TypeScript resolution** |
| `test/conformance.test.ts` | **45 / 45** applicable frozen v2 scenarios passed, 0 failed, 0 skipped |
| **Total** | **25 tests passed, 45 frozen scenarios passed** |

The conformance target (`test/support/target.ts`) drives the real RuntimeCore;
Canon framing, blob storage, file mutation, and the pure compiler are the
frozen reference fakes standing in for A2/A4. Crash injection, retention,
corruption, repair, symlinks, and the agent loop all ran. The
`jsonrpc-stdio-process-boundary` scenario was excluded because it spawns the
reference sidecar and exercises A3/A6 transport, not this package.

## 4. Frozen conformance coverage

45 of 46 scenarios in `packages/conformance` passed against RuntimeCore,
including `sequential-runs-per-task`, `cancel-races-provider-completion`,
`one-provider-turn-and-one-outstanding-tool`, `unresolved-survives-cancel`,
`reconcile-window-is-reentrant`, `crashed-read-aborts-and-does-not-block`,
`torn-tool-started-and-finished-appends`, `unknown-outcome-blocks-mutations`,
`agent-loop-read-write-and-limit`, `agent-loop-write-requires-user-approval`,
`agent-loop-projection-is-bounded-and-redacted`,
`aborted-turn-never-executes-a-tool-call`, and
`compile-attestation-budget-and-purity`.

Invariants evidenced: CMD-1..3, RUN-1..14 (RUN-12 does not exist), TOOL-1..12
(through the gateway), PROV-1..8, AGENT-1..6, REC-1..15, CMP-1/2/3/7a/8/9/11/14,
CANON-9/10 control-row handling, and the transport invariants implemented by the
reference `DurableTransport`. `REC-14`'s previously partial half (reconciling a
terminal run's tool with no later active run) is now exercised.

## 5. Accepted non-claims

- No Canon framing/storage, snapshot verification, file mutation, JSON-RPC
  transport, or Theia UI is implemented here (A2/A3/A4/A5 own those).
- Passing conformance here means **RuntimeCore + frozen reference stand-ins**,
  not an integrated production composition with A2/A4's real packages.
- No Windows power-loss durability claim (FS-6, §18.4).
- Redaction is a heuristic pattern table (SEC-9, §18.17); Canon/blobs are not
  secret-free.
- Tool-result projections are ephemeral; provider private context is not
  reconstructed after restart (AGENT-6, §18.13).
- The OpenAI-compatible adapter was tested only against a local mock HTTP
  server. No real provider, paid API, or external network was used. A real
  provider smoke remains NOT_RUN unless externally credentialed.
- No performance characterization (startup verification, memory, large
  branches) was performed by A1.
- Electron's embedded Node (`ELECTRON_RUN_AS_NODE=1`) was not exercised by A1;
  the sidecar launch is A3's responsibility. The compiled bundle is plain ESM
  JavaScript, so it needs no type stripping.
- Tests ran on Node 26.13.1, not on the pinned 22.24.0 toolchain.

## 6. CONTRACT_ISSUE items

### CONTRACT_ISSUE-1 — `ToolGateway.propose` cannot express the provider tool-call id

`tool.proposed` must carry `providerToolCallId` and `origin: "provider"`
(TOOL-12, PROV-7), but the frozen
`ToolGateway.propose(input: ToolScope & { toolName; args })` input has no field
for it. A gateway implementing only the frozen signature cannot produce the
required durable evidence.

Reproduction: run an agent loop whose provider returns a `tool_call`; the
`tool.proposed` row must record the provider id and origin.

Resolution used here (no contract edit, no competing schema): A1 passes
`providerToolCallId` and `origin` as an **additive host-level extension** on the
gateway input (`test/support/gateway.ts` honors it). A4's gateway must honor the
same optional fields, or the contract must add them in a MINOR revision. Until
then the `tool.proposed` provider-id evidence is an integration obligation, not
something A1 can enforce through the frozen port alone.

### CONTRACT_ISSUE-2 — the composition surface has no snapshot attestation or evidence slot

A3's `RuntimeCoreOptions` provides `canon`, `transport`, `compile`, `tools`,
`blobs`, `controls`, `provider`, `secrets`, but no verified snapshot source
(CMP-7a) and no file-state evidence source (REC-2).

Resolution used here: optional `snapshots` and `evidence` fields on A1's
options. `compile()` fails closed with `COMPILE_UNVERIFIED_CANON` when no
attestor is injected; recovery without `evidence` still marks unknown outcomes
and blocks, but requires a human decision. A3 must pass A2's attestor and A4's
evidence adapter for Compile and automatic hash reconciliation to work.

## 7. Integration risks for the coordinator

1. **Ownership seam (highest risk).** A4's `ToolGateway` must append the
   durable `tool.*` events to the **same** transport the runtime uses, before
   returning, with the `scope.commandId/projectId/taskId/runId`. A1 appends
   `command.received`/`command.completed`, `run.blocked`/`run.unblocked`,
   `tool.result_projected`, and recovery tool events itself. A gateway that
   returns a proposal without a durable `tool.proposed` row is rejected with
   `CANON_INTEGRITY`. Duplicate receipt or run-event writers will corrupt replay.
2. **Control records.** A2's `openCanon` must not append control rows itself;
   A1 appends `controls.leaseBreak` then `controls.repair` before
   `runtime.started`/`restarted`, exactly once.
3. **Lifecycle.** A1 never closes Canon or transport; A3 closes in the order
   core → blobs → transport → Canon (lease last).
4. **`providerToolCallId` extension.** See CONTRACT_ISSUE-1. A4 must accept it
   or the agent-loop evidence is wrong.
5. **Snapshot/evidence wiring.** See CONTRACT_ISSUE-2. Without `snapshots`,
   `compile()` always fails closed; without `evidence`, automatic
   applied/not_applied recovery is unavailable (safe but manual).
6. **Provider construction.** `createProvider()` only builds the explicit HTTP
   provider. A `fake` transport must be supplied as an instance to
   `runAgentLoop(provider, ...)`; there is no default endpoint, no environment
   key, and no implicit hosted inference.
7. **Build shape.** `build.mjs` bundles the frozen contracts TypeScript sources
   into `dist/index.js` with esbuild and emits declarations with `tsc`
   (rewriting `.ts` specifiers to `.js`). A6's root build must either call this
   script or compile the contracts sources into the package's own dist; runtime
   resolution of `@violette/contracts`'s TypeScript entry is not supported.
8. **Reference-fake install.** Running the offline tests requires `npm ci` in
   `packages/conformance` so its `@violette/contracts` import resolves. The
   frozen package and its tests are unmodified.
9. **REC-14 divergence.** The reference `reconcile` admission rejects terminal
   runs; A1 intentionally admits reconciliation for unknown tools regardless of
   active-run state (the contract's requirement). Any shared scenario that
   depends on the reference's stricter behavior will need reconciliation with
   this decision, not a silent copy of it.

## 8. Deliverables

- `packages/runtime-core/src/**` — RuntimeCore, projection, provider adapters,
  SSE decoder, tool-result projection, composition types.
- `packages/runtime-core/dist/index.js` + declarations (gitignored, produced by
  `npm run build`).
- `packages/runtime-core/test/**` — offline tests, mock HTTP provider,
  conformance target, reference-fake composition (test-only).
- `packages/runtime-core/package.json` + `package-lock.json` (pinned deps),
  `tsconfig.json`, `tsconfig.test.json`, `build.mjs`, `.gitignore`.
- This report.
