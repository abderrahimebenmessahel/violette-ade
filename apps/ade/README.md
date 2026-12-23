Part of Violette ADE — see the [root README](../../README.md) for upstream attribution.

# Violette ADE — Theia shell over the real A1–A4 runtime

A Theia 1.77.1 / Electron 45.4.1 desktop shell around the frozen Violette ADE runtime
contract 2.0.0. The shell talks to one out-of-process runtime sidecar over the
frozen JSON-RPC 2.0 stdio protocol. **The sidecar is the real A1–A4 composition**
(A1 `runtime-core`, A2 Canon/Compile/Blob, A3 runtime host + transport, A4
execution + review) loaded from the packaged `@violette/skeleton-composition`
module. Tracking: one project, one task, sequential runs, one active run, and
exactly `read` / `write` / `edit` in the agent tool surface.

**Not production software.** No signing, auto-update, installer branding, MCP,
browser preview, vector database, remote development, multi-agent orchestration,
or agent bash exists here. No default network provider is configured.

## Pinned toolchain

| Component | Pin |
|---|---|
| Node (development/CI) | `22.24.0` |
| npm | `10.9.9` |
| Theia | `1.77.1` |
| Electron | `45.4.1` |
| TypeScript | `5.9.3` |
| electron-builder | `26.18.0` |

Dependencies are exact-pinned in `package.json` and `package-lock.json`. Node
type stripping is not used for production: `build:extension` compiles TypeScript
to JavaScript first.

## Commands

```bash
npm ci --ignore-scripts
node node_modules/electron/install.js   # fetch pinned Electron 45.4.1
npm run prepare:native       # standard native toolchain; see below
npm run build:prod           # stage real runtime + extension + Theia prod build
npm run package:win          # unsigned dist-release2/win-unpacked
npm run verify:unsigned
npm run verify:no-gate-hacks
npm run test:unit            # shell + real-runtime integration tests
npm run test:packaged        # packaged scenarios against the real runtime
npm run build:e2e            # explicitly designated E2E build (flag flipped)
npm run check:prereqs
```

Theia's build needs its native addons (`drivelist`, `native-keymap`,
`@theia/ffmpeg`, `keytar`, `node-pty`). The normal build path requires Visual
Studio 2022 Build Tools with the C++ workload and Windows SDK 10.0.26100.0.
`scripts/prepare-native.mjs` refuses to fabricate prebuilt substitutes.

**Local package evidence caveat.** This host has no Visual Studio/SDK. The
unsigned package was produced with the real Electron-45 PE addons already
compiled by the accepted desktop gate, copied into this app's `node_modules` as
build cache. `prepare:native` was not run; the standard native toolchain path
remains unproven for this app until CI runs it. No `Module._load` patch, fake
native binary, drivelist shim, or runtime fallback exists.

## Process model

```
renderer (Theia frontend)          window.__violetteE2E only in an E2E build
  │ Theia RPC: /services/violette/ade
Theia backend (forked by Electron main)
  │ frozen JSON-RPC 2.0 over stdio (A3 @violette/client-sdk)
runtime sidecar (ELECTRON_RUN_AS_NODE=1, out of process)
  │ loads <resources>/runtime/skeleton-composition/dist/index.js
A1 RuntimeCore → A2 Canon/Compile/Blob → A4 execution/review
```

The Electron main process supervises the **Theia backend** on the same learned
port and reuses the main-process security token across backend restarts. The
backend owns the **runtime sidecar** lifetime. The renderer never spawns a
process, never appends a durable event and never allocates `seq`.

When the sidecar has an explicitly configured provider, `command.task.start`
admits the run and starts A1's background agent driver inside the sidecar. The
driver streams provider deltas over the existing ephemeral `violette/event`
path, pauses at a user write/edit approval, resumes after the existing
`command.tool.decide` + `command.tool.execute`, and completes through the
existing `completeRun` path. There is no provider-turn or run-complete wire
command. With no provider, the composer is disabled with “Provider not
configured” and the host-driven command surface remains available.

### Runtime resources and argv

The package ships the real runtime at:

```
resources/runtime/runtime-host/dist/bin/sidecar.js
resources/runtime/skeleton-composition/dist/index.js
```

`scripts/stage-runtime.mjs` copies both from `packages/*/dist` and records the
exact staged file hashes plus the build variant in
`resources/runtime/manifest.json`. `electron-builder.yml` ships only
`resources/runtime`; the workspace extension package is build-time input and is
excluded from the application.

The sidecar argv is the normative one:

```
<electron.exe> <resources>/runtime/runtime-host/dist/bin/sidecar.js
  --storage-root <userData>/violette/projects/<key>
  --canon-dir    <storage-root>/canon
  --blob-dir     <storage-root>/blobs
  --project-root <opened project>
  --project <slug> --task <taskId> --branch <branchId>
  --composition <resources>/runtime/skeleton-composition/dist/index.js
  --subscription-queue 512 --max-frame-bytes 1048576
  [--provider <explicit JSON configuration>]
```

The application fails closed when a required resource is absent. A normal build
never passes `--provider`: there is no default network provider, no environment
fallback, and no credential in argv, events, logs, or storage paths. The
designated E2E build may pass one explicit deterministic local provider
(`transport: "fake"`, no network, no credential) only when the launch also sets
`VIOLETTE_E2E_PROVIDER=deterministic`; the normal composition rejects a fake
provider configuration with `PROVIDER_CONFIG_REQUIRED`.

Lifetime: stdio EOF is the primary parent-lifetime signal (shutdown closes
stdin; a backend crash closes the pipe). The stdout pipe is always drained by the
A3 client and is never paused as flow control. A replacement sidecar is spawned
only after the previous child has exited, so one project never has two writers.

### Storage

Canon and blobs live outside the opened project, under Electron userData:

```
<userData>/violette/projects/<storageKey(projectId)>/{canon,blobs}
```

The tool-confined project root cannot reach Canon frames, the writer lease, or
content blobs. `<project>/.violette` is refused.

## Layout

```
apps/ade/
  packages/ade-shell/src/
    common/contracts.ts      frozen 2.0.0 wire-type projection (parity-tested)
    common/view-model.ts     pure run/approval/unresolved reducer
    common/rpc.ts            shell-only Theia RPC surface
    common/e2e-build.ts      normal-build stub (E2E_BUILD = false)
    node/runtime/
      client-sdk-adapter.ts  the ONLY runtime wire adapter (A3 SidecarClient)
      host.ts                supervision, one subscription, command envelopes
      storage.ts             external production storage layout
      resources.ts           packaged real-runtime resource resolution
    node/e2e/control.ts      normal-build E2E controller stub
    node/server.ts           Theia backend service, per-connection sessions
    node/review-service.ts   A4 ReviewService review source
    browser/                 shell widget, Theia editor/dialog/terminal adapters
    browser/e2e-contribution.ts  normal-build no-op contribution stub
    electron-main/           same-port backend supervisor (isolated)
  packages/ade-shell/e2e/    build-time-only E2E modules (never in a normal build)
  scripts/                   build, stage, package, verify, packaged smoke
  evidence/                  packaged results and screenshots
```

There is no test runtime in this tree. The normal build compiles stubs only; the
designated E2E build temporarily installs the `packages/ade-shell/e2e/`
templates, builds, and restores the stubs. The normal app.asar contains no E2E
control module and no deterministic provider.

## Safety behavior implemented

- Approval is bound to `(toolCallId, proposalHash)` and the proposal's
  `baseContentHash`; the card shows the full hashes. `APPROVAL_MISMATCH` and
  stale/unknown rejects are surfaced, never auto-retried.
- `command.tool.decide` records the durable approval; the mutation happens on the
  separate `command.tool.execute`. The UI issues exactly one execute after an
  approval.
- A `tool.outcome_unknown` is task-scoped. The mandatory resolution panel shows
  the target path, base/planned/observed hashes, pre-image ref and temp-file
  presence, and says explicitly that cancellation does not resolve it.
- Reads and cancellation remain available while a run is blocked; mutating
  approvals and provider turns are refused by the runtime.
- A successful write/edit is described as **"committed in the running system"**
  with the honest `directorySync` result. There is no power-loss durability
  claim.
- Review data comes from A4: exact pre-image from the verified blob, exact
  post-image only while the file matches, hashes, drift/binary/missing states,
  256 KiB display bound.
- The Theia user terminal is separate from agent execution; the agent surface is
  `read` / `write` / `edit` only.

## E2E control surface

`window.__violetteE2E` exists only when the package was built with
`npm run build:e2e` **and** launched with `VIOLETTE_E2E=1` +
`VIOLETTE_E2E_ROOT`. That build temporarily installs real modules from
`packages/ade-shell/e2e/`; the normal build (`npm run build:prod`) compiles a
no-op contribution and a null controller instead, so the module and marker are
absent from the normal package. The deterministic provider is opt-in per launch
(`VIOLETTE_E2E_PROVIDER=deterministic`) and is the only model path used by the
packaged product-path test. `runModelLoop`, when present in the E2E surface,
drives the actual composer and real sidecar; the old in-process model loop is
deleted. See `docs/integration/PRODUCT_LOOP.md`.

## Theia internal API risk

The app uses deep Theia imports (electron-main application, RPC proxy/connection
providers, file dialog, DiffUris, InMemoryResources, TerminalService, ReactWidget).
They are isolated in `browser/theia-adapters.ts`, `browser/client.ts` and
`electron-main/`. A Theia upgrade requires re-checking the token behavior, the
protected backend-supervision methods, `createWindowUri`, and the diff/editor
APIs. The accepted gate's `TOKEN_ADAPTER.md` checklist still applies.
