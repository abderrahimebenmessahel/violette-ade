# A3 — Runtime Host, Sidecar Boundary, and Client SDK

- **Owner:** A3
- **Branch:** `agent/a3-runtime-host`
- **Baseline:** `contracts-v2.0.0` / `1185ddae75b41862954d04aceeb2e302698ec850`
- **Contract:** `2.0.0` (frozen; not modified)
- **Status:** Implemented, tested on Windows with Node 22.24.0, Node 26.13.1,
  and Electron 45.4.1's embedded Node 24.22.3 via `ELECTRON_RUN_AS_NODE=1`.
- **Packages:** `packages/runtime-host/**`, `packages/client-sdk/**` only. No frozen
  file, root build file, or another track's file was changed.

---

## 1. Scope

A3 owns the out-of-process sidecar boundary: composition, the real JSON-RPC 2.0 stdio
server, the durable publish-after-fsync transport with bounded subscriber queues, run
hosting, shutdown/restart orchestration, and the typed client the Theia backend uses.

A3 does **not** implement the agent loop, Canon/Compile, file mutation, the Theia shell,
or root build configuration. Those ports are injected through one composition module.

## 2. Process topology

- One sidecar per active project host, enforced by `composeRuntime` (one `open()` per
  composition instance) and by A2's Canon lease across processes.
- The sidecar is the sole writer. It acquires the lease, verifies/replays Canon, emits
  the startup/recovery rows, and only then accepts a request.
- The shell never allocates durable `seq`. Only the transport inside the sidecar
  assigns `seq` and `canonRef`.
- The sidecar is spawned with `shell: false`. The client SDK never spawns; the Theia
  backend owns lifetime (A5).
- Shutdown responds, ends subscriptions, drains in-flight work with a bounded timeout,
  then disposes the runtime, which releases the lease last.
- A hard kill leaves a stale lease. The frozen Canon treats a dead PID as stale on this
  platform and permits takeover; the restart test exercises this.

## 3. Composition

`composeRuntime(factories, options?)` is the single wiring module. It performs exactly
one order:

```
canon.open (lease, verify, repair, override)
  -> HostEventTransport(canon, maxQueuedEvents)
  -> blobs.open + init
  -> compile.create
  -> tools.create({projectRoot, blobs, transport, canon})
  -> runtime.create({scope, canon, transport, blobs, compile, tools, controls, ...})
  -> core.init()   (replay, control rows, runtime.started/restarted, reconciliation)
  -> serve
```

Shutdown order is `core.dispose -> transport.close -> blobs.close? -> canon.close`
(lease last). `composeRuntime` refuses a second open, refuses non-injected/non-absolute
roots, and fails closed for an `http` provider without an injected credential boundary.

**Control-record ownership.** `canon.open` returns `CanonControlRecords`
(`leaseBreak`, `repair`, `lease`). The runtime core receives them and **must** append
`canon.lease_broken` then `canon.repaired` before its `runtime.started`/
`runtime.restarted` row, then run recovery. The host never appends them itself.

**Head check.** After `core.init()` resolves, the composition requires
`headSeq >= 0`: a runtime that serves commands without a durable startup row is refused.

## 4. JSON-RPC boundary

Methods exactly as frozen (CONTRACTS §16):

- `violette/initialize` — version negotiation (`contractVersion`, `protocolVersion`),
  session id, project/task/branch, `headSeq`, `runState`, `runId`, method list, runtime
  identity (`pid`, `nodeVersion`, `electron`, `platform`). Results are additive fields
  over the reference shape; the reference client ignores them.
- `violette/command` — validates the command envelope with the frozen
  `validateCommandEnvelope` **at receipt**. A rejected envelope writes no row and
  returns `SCHEMA_VERSION_UNSUPPORTED`, `EVENT_TOO_LARGE`, or `ENVELOPE_INVALID`.
  A project/task that is not this host's scope is `INVALID_PARAMS`. A non-`read`/
  `write`/`edit` tool name is `TOOL_NOT_ALLOWED` at the boundary.
- `violette/subscribe` (`afterSeq`), `violette/unsubscribe`, `violette/ping`,
  `violette/shutdown`.
- Server notifications: `violette/event`, `violette/subscription_failed`,
  `violette/subscription_ended`.

Framing is LF-delimited UTF-8, CR tolerated, blank lines ignored, multiple frames per
chunk and split frames supported. Malformed and oversized frames produce typed errors
without corrupting the decoder. A partial frame at EOF is reported before clean stop.
Requests are dispatched concurrently (the runtime's own serialization is normative);
the host bounds concurrent requests (default 1024) to keep memory finite.

Cancellation is the durable `command.run.cancel` command. There is no
`$/cancelRequest`, no network listener, and no second wire protocol.

## 5. Durable transport, subscriptions, backpressure

`HostEventTransport`:

- `append` is serialized; it calls the Canon port (which fsyncs) and only then
  publishes (TRANS-1).
- `subscribe(afterSeq)` replays `Canon.readAfter(afterSeq)`, then joins live delivery;
  duplicates are suppressed by `seq`; a hole fails with `EVENT_GAP`; a position before
  retained history fails with `EVENT_GAP` and the earliest seq (TRANS-2/3/5/7).
- Every subscriber queue is bounded (`--subscription-queue`, default 512). On overflow
  the subscription fails with `BACKPRESSURE` and the last delivered seq; resync is
  `subscribe(afterSeq)` (TRANS-10). Memory cannot grow unbounded.
- `close()` ends all subscribers; appends after close fail.

The server pump additionally enforces seq continuity and duplicate suppression before a
frame reaches the pipe. On failure it sends `violette/subscription_failed` with the typed
error and `lastDeliveredSeq`.

## 6. Configuration and secrets

- Storage roots are injected as absolute paths (`--storage-root`, optional
  `--canon-dir`, `--blob-dir`, `--project-root`). Nothing is hard-coded or read from the
  environment.
- Provider configuration is explicit (`--provider` JSON). `http` requires
  `networkEnabled: true`, an explicit `baseUrl`, and a `SecretRef` handle. Unknown
  provider fields are rejected, so a raw key cannot be smuggled in as `apiKey`.
- The spawned sidecar has **no** credential boundary. `composeRuntime` accepts an
  optional `secrets: SecretBoundary` supplied by an embedding host; without it an
  `http` provider fails closed with `PROVIDER_CONFIG_REQUIRED`.
  `createInjectedSecretBoundary(source)` is the only production path from `SecretRef`
  to a value; it has no default source and never reads the environment.
- Command envelopes, events, errors, logs, and process listings contain no credential
  value. Startup failure diagnostics are a single typed JSON line on stderr.

## 7. Packaging and runtime compatibility

`npm run build` emits plain JavaScript to `dist/` (target ES2022, NodeNext ESM). The
frozen contracts package ships TypeScript source, so the build compiles those exact
sources into `dist/node_modules/@violette/contracts` and writes a minimal package
manifest. The frozen package is read, never modified. This makes the sidecar runnable
without Node type stripping:

- Node 22.24.0 (declared development/CI runtime) — tested.
- Node 26.13.1 — tested.
- Electron 45.4.1 embedded Node 24.22.3 with `ELECTRON_RUN_AS_NODE=1` — tested; the
  test asserts `runtime.electron` is `45.x` and `runtime.nodeVersion` is `v24.x`.
- No native dependencies.

`dist/` and `node_modules/` are git-ignored; dependencies are pinned exactly.

## 8. Client SDK

`SidecarClient.attach(io)` maps to the frozen methods:

- `initialize`, `command` (local envelope validation before transmit), `ping`.
- Typed helpers: `startTask`, `cancelRun`, `proposeTool`, `decideTool`, `executeTool`,
  `reconcileTool`, `appendSessionNote`. They build scoped envelopes with an explicit
  timestamp and UUID `commandId`; `runId` comes from the explicit argument or the last
  `run.started`.
- `subscribe(afterSeq)` returns an async-iterable `SidecarSubscription` with a bounded
  buffer. Duplicates are dropped; a hole fails with `EVENT_GAP`; overflow fails with
  `BACKPRESSURE` and the last delivered seq. `resync(subscription)` re-subscribes from
  `lastSeq`.
- `unsubscribe`, `waitForRunTerminal(runId?)` from observed durable terminal events,
  `shutdown`/`close`.
- `reconnect(io)` re-initializes a new sidecar and re-subscribes every active
  subscription from its last consumed seq, returning `resubscribed` keyed by the
  previous subscription id. Pending commands reject as `COMMAND_OUTCOME_UNKNOWN`;
  they are never retried.

## 9. Public API

From `@violette/runtime-host`:

- `composeRuntime(factories, options?)`, `runSidecarHost(options)`
- `HostEventTransport`, `BoundedEventQueue`, `SidecarServer`, `FrameWriter`
- `parseSidecarArgs`, `createInjectedSecretBoundary`
- Types: `RuntimeComposition`, `OpenRuntime`, `RuntimeCore`, `RuntimeCoreOptions`,
  `CompositionFactories`, `CanonFactory`, `CanonOpenOptions`, `CanonOpenResult`,
  `CanonControlRecords`, `BlobStorePort`, `BlobStoreFactory`, `CompileFactory`,
  `ToolGatewayFactory`, `ToolGatewayFactoryOptions`, `RuntimeHostConfig`,
  `HostProviderConfiguration`, `SecretBoundary`, `SecretSource`.

From `@violette/client-sdk`:

- `SidecarClient` (`attach`, `initialize`, `command`, typed helpers, `subscribe`,
  `unsubscribe`, `resync`, `reconnect`, `waitForRunTerminal`, `shutdown`, `close`,
  `state`, `runId`, `stderrText`, `activeSubscriptions`)
- `SidecarSubscription`, `SidecarIo`, `ReadableStreamLike`, `WritableStreamLike`
- Types: `InitializeResult`, `TaskStartResult`, `CommandResult`, `CommandMeta`,
  `ReconnectResult`, `SidecarClientOptions`.

The sidecar binary is `dist/bin/sidecar.js` and the package declares
`bin: violette-runtime-sidecar`. It requires `--composition <absolute path or bare
specifier>`; that module must export `createRuntimeComposition(config)`.

## 10. Expected A1/A2/A4 exports and responsibilities

The exact structural types are `packages/runtime-host/src/composition/types.ts`.
Required integration exports:

**A2 — Canon + Compile**

```ts
openCanon(options: CanonOpenOptions): Promise<CanonOpenResult>;
createCompiler(): CompilePort;
```

`openCanon` is the only Canon opener: it acquires the lease, verifies the branch,
performs an authorized repair/override, and returns control records. It must not append
the control events itself.

**A4 — Blobs + Tool Gateway**

```ts
openBlobStore(options: { blobDir: string }): Promise<BlobStorePort>;
createToolGateway(options: ToolGatewayFactoryOptions): ToolGateway;
```

`BlobStorePort` is the host-level port in `composition/types.ts` (`init`, `put`,
`read`, optional `close`). The tool gateway appends through the injected transport, not
directly to Canon.

**A1 — Runtime core**

```ts
createRuntimeCore(options: RuntimeCoreOptions): Promise<RuntimeCore> | RuntimeCore;
```

Must: replay the verified branch including control rows; append
`controls.leaseBreak`, then `controls.repair`, then `runtime.started`/
`runtime.restarted`; run crash reconciliation; expose `runState()`/`runId()`;
implement the seven command handlers with the reference result fields; and **not**
close the transport or Canon (the host owns them).

Integration module (final packaging):

```ts
export function createRuntimeComposition(config: RuntimeHostConfig): RuntimeComposition {
  return composeRuntime({
    canon: { open: openCanon },
    blobs: { open: openBlobStore },
    compile: { create: createCompiler },
    tools: { create: createToolGateway },
    runtime: { create: createRuntimeCore },
  });
}
```

## 11. Required A5 lifecycle callbacks

1. **Resolve paths/scope**: choose an absolute storage root per project host and the
   project/task/branch slugs. On `CANON_LOCKED` with `requiresHumanOverride`, collect a
   human decision id and respawn with `--unlock-decision`; for a repairable tail, use
   `--repair-decision`.
2. **Spawn**: fixed executable (`process.execPath`, or the Electron binary with
   `ELECTRON_RUN_AS_NODE=1`), fixed args, `stdio: ["pipe","pipe","pipe"]`,
   `shell: false`. Never route through a shell.
3. **Attach**: `SidecarClient.attach({stdin, stdout, stderr, on, removeListener, kill,
   pid})`. Keep a stderr listener; it carries one typed JSON line on startup failure.
4. **Initialize**: await `initialize()`; on failure surface the typed error and kill.
5. **Drain**: subscribe once at startup (`-1`) and consume continuously. The backend —
   not the renderer — must keep reading stdout. On `BACKPRESSURE`, call
   `client.resync(subscription)` from its `lastSeq`; never let the pipe stop being read.
6. **Commands**: map UI actions to the typed helpers. Stop is `cancelRun`; approvals are
   `decideTool` with the exact `proposalHash`; reconciliation is `reconcileTool` with a
   human `decisionId`. The UI never sends `seq`.
7. **Exit**: on sidecar exit, show a disconnected state. Pending commands are
   `COMMAND_OUTCOME_UNKNOWN`; do not retry them under a new `commandId`. Respawn a new
   sole writer only after the old process is gone; then `client.reconnect(newIo)`,
   which re-initializes and re-subscribes from the last consumed seq. Blocked runs are
   repaired by the runtime's normal startup reconciliation.
8. **Shutdown**: `client.shutdown()`, wait for process exit (bounded), then `kill()`.
   Never spawn a second sidecar for the same project host.

## 12. Tests and results

Commands were run from the package directories. `fnm exec --using=22.24.0` selects the
declared runtime; the default was Node 26.13.1. The Electron binary was supplied via
`VIOLETTE_ELECTRON_BIN` (the desktop-gate worktree artifact; not committed).

| Check | Command | Result |
|---|---|---|
| runtime-host typecheck | `npx tsc -p tsconfig.json` | pass |
| client-sdk typecheck | `npx tsc -p tsconfig.json` | pass |
| runtime-host build | `node scripts/build.mjs` | pass (self-contained `dist/`) |
| runtime-host tests, Node 22.24.0 | `fnm exec --using=22.24.0 -- node --test "test/**/*.test.ts"` | **36 tests / 9 suites, 36 pass, 0 fail, 0 skipped** |
| runtime-host tests, Node 26.13.1 | `node --test "test/**/*.test.ts"` | **36/36 pass** |
| Electron embedded Node | same, `VIOLETTE_ELECTRON_BIN` set | pass: Electron `45.x`, Node `v24.x` |
| client-sdk tests, Node 22.24.0 | `fnm exec --using=22.24.0 -- node --test "test/*.test.ts"` | **9 tests / 2 suites, 9 pass** |
| client-sdk tests, Node 26.13.1 | `node --test "test/*.test.ts"` | **9/9 pass** |
| frozen conformance | `tsc -p tsconfig.json` + `node --test "test/**/*.test.ts"` | **71/71 pass** (unchanged) |
| adversarial regression | same | **30/30 pass** (unchanged) |

Coverage of the required A3 behavior:

- `test/unit/host-config.test.ts` — injected absolute roots, defaults, slug/decision
  validation, raw-secret smuggling rejected, http provider fail-closed.
- `test/unit/transport.test.ts` — persist-before-publish (gated Canon append), replay
  plus live join, duplicate suppression, replay hole `EVENT_GAP`, bounded queue
  `BACKPRESSURE` with last seq, resync, retained-history gap, close.
- `test/unit/server.test.ts` — version negotiation, envelope rejection at receipt with
  no dispatch, cross-project/task rejection, `TOOL_NOT_ALLOWED`, all seven commands,
  replay/live, duplicate suppression, injected `EVENT_GAP`, unsubscribe, shutdown drain,
  split frames, CRLF, malformed/oversized frames, EOF partial frame.
- `test/unit/composition.test.ts` — exact wiring order, instance identity, control-record
  handoff, one-open guard, provider fail-closed, Canon close on failure, dispose order.
- `test/e2e/stdio-process.test.ts` — the frozen RPC scenario through the real pipe:
  initialize, start, propose/execute (policy-approved read), live `tool.failed`,
  second logical session, duplicate `commandId` replay, version rejection, durable
  cancellation and `run.cancelled`, clean shutdown, restart with seq continuity.
- `test/e2e/backpressure.test.ts` — production transport queue overflow, typed
  `BACKPRESSURE` over the pipe with `maxQueuedEvents` and last seq, resync recovers all
  durable events exactly once.
- `test/e2e/process-death.test.ts` — split/malformed/oversized frames over the real
  pipe; hard kill detected; subscription fails typed; a new sole writer takes the stale
  lease; reconnect resumes contiguously and observes `runtime.restarted`.
- `test/e2e/electron-node.test.ts` — compiled sidecar under Electron's embedded Node
  with a plain-JS composition and no TypeScript loading.

## 13. Frozen conformance coverage (A3-relevant IDs)

| ID | Where exercised |
|---|---|
| ENV-2, ENV-6, ENV-7 | envelope rejection at receipt (`SCHEMA_VERSION_UNSUPPORTED`, `ENVELOPE_INVALID`), no runtime dispatch |
| RPC-1, RPC-2 | split/multiple/CRLF frames, malformed and oversized frames, EOF partial frame |
| RPC-3, RPC-5 | JSON-RPC id independent of `commandId`; typed errors through the pipe |
| RPC-4 | durable `command.run.cancel`, terminal event observed |
| RPC-6 | receipt validation; no row/write on rejection (fake runtime asserts zero calls) |
| RPC-7 | subscribe/unsubscribe/shutdown/replay/live; `BACKPRESSURE` failure and resync over the real pipe |
| RPC-8 | real child process; logical sessions on one pipe; duplicate delivery absorbed |
| TRANS-1 | gated Canon append: publication only after append resolves |
| TRANS-2, TRANS-3, TRANS-4, TRANS-5 | replay/live join; duplicate suppression; `EVENT_GAP` |
| TRANS-6 | restart over the same directory continues seq; `runtime.restarted` first |
| TRANS-7 | retained-history gap typed |
| TRANS-9 | duplicate command after restart returns the recorded result |
| TRANS-10 | bounded queue → `BACKPRESSURE` + last seq; resync |
| TOOL-7 | duplicate `commandId` replay over the pipe |
| RUN-3/RUN-6 | one active run and idempotent cancellation through the pipe (reference core) |
| SEC-1, SEC-4 | no environment credential read; raw key rejected; no credential in frames |

`RPC-7` remains marked `partial` in the frozen traceability matrix and is owned by A6;
this report supplies the A3-side end-to-end evidence, not a traceability edit.

## 14. Accepted non-claims

- **Backpressure trigger.** The bounded-queue failure, failure notification, and resync
  are proven end-to-end through the real stdio pipe using a deliberately slow
  subscription. On Windows, a **paused** stdout reader freezes the child's event loop
  (measured: stdin reads and timers stop), so "the OS pipe itself outruns the queue" is
  not claimed. The queue bound and failure semantics are claimed and tested.
- **Physical multi-connection stdio** is not implemented; logical sessions on one pipe
  are (L4).
- **No secret transport to a spawned sidecar.** An `http` provider cannot be enabled in
  the sidecar without an embedding host supplying a credential boundary.
- **No Theia or Electron packaging.** Only runtime compatibility with Electron's Node
  is tested.
- **No POSIX evidence.** All runs were on Windows; the fsync/rename claims remain A2/A4's.
- **No performance claim.** Subscriber memory is bounded by event count (default 512);
  worst case is `512 × MAX_EVENT_BYTES` per subscription. A5 may lower the bound.
- **Result shapes are not schema-frozen.** The contract freezes envelopes/events, not
  JSON-RPC results; A3 matched the reference server's result fields.
- **No durability claim** beyond the frozen Canon/execution contracts. The host
  orchestrates ordering; it does not add a durability primitive.

## 15. CONTRACT_ISSUE

None. No frozen contract, schema, or conformance file was modified.

Observed, non-defect contract gaps for the coordinator:

1. The contract specifies envelopes and event schemas, not JSON-RPC **result** shapes
   or `initialize` params/results. A3 matched the reference server exactly and added
   only additive `initialize` fields (`runId`, `runtime`). If these must be frozen, it
   is a MINOR contract change, not a silent divergence.
2. `canon.unlock`/repair are startup options by design; the host exposes them as
   explicit flags and does not add an RPC command.

## 16. Integration risks

1. **Windows stdio freeze (high).** The child's stdout pipe is synchronous. If the
   backend stops reading stdout, the sidecar freezes: stdin, timers, and the event loop
   stop until the pipe drains. A5 must always drain stdout, independently of UI
   rendering, and must not use indefinite pause as flow control. A blocked sidecar can
   only be recovered by draining or killing it.
2. **Composition interface mismatch (high).** A1/A2/A4 must meet the signatures in
   §10. In particular, A2 must be the only Canon opener and A1 must not close Canon or
   the transport. If A1 owns its own Canon/transport internally, the integration cannot
   use `composeRuntime` without duplicating a writer; resolve before A5 wiring.
3. **Control-record ownership (medium).** If both A1 and the host append
   `canon.lease_broken`/`canon.repaired`, the branch receives duplicate control rows.
   The host does not append them; A1's core must.
4. **Result-shape coupling (medium).** A1's command results must expose the fields the
   reference exposes (`runId`, `replayed`, `seq`, `toolCallId`, `proposalHash`,
   `state`, `status`, `error`). The client/A5 read them.
5. **Startup failure UX (medium).** A failed open (ambiguous lease, repairable tail)
   exits non-zero with one JSON line on stderr. A5 must map it to a human decision and
   respawn with the decision flag; it must not auto-delete a lock.
6. **Single writer (high).** A5 must never run two sidecars for one project host,
   including during restart. Wait for exit before respawning; the lease is advisory.
7. **Consumer discipline (high).** A5 must consume every subscription. On
   `BACKPRESSURE`, resync from `lastSeq`; a subscription that is created but never
   consumed will fail by design, not buffer forever.
8. **Electron CI artifact (medium).** The embedded-Node test skips unless
   `VIOLETTE_ELECTRON_BIN` is set. CI must provide the pinned Electron binary to keep
   this check non-skipped.
9. **Duplicate contracts copies in dist (low).** Each package compiles the frozen
   contracts source into its own `dist/node_modules`. Values are plain JSON and
   `isVioletteError` is structural, so cross-copy use is safe; a production bundler can
   deduplicate.
10. **`initialize.runId` semantics (low).** It reports the runtime's current run record,
    which may be terminal. Use `client.runId` (cleared by terminal events) for
    "active run" decisions.
