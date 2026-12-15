# Nova ADE — Theia shell over the real A1–A4 runtime

A Theia 1.77.1 / Electron 45.4.1 desktop shell around the frozen NOVAADE runtime
contract 2.0.0. The shell talks to one out-of-process runtime sidecar over the
frozen JSON-RPC 2.0 stdio protocol. **The sidecar is the real A1–A4 composition**
(A1 `runtime-core`, A2 Canon/Compile/Blob, A3 runtime host + transport, A4
execution + review) loaded from the packaged `@novaade/skeleton-composition`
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
renderer (Theia frontend)          window.__novaadeE2E only in an E2E build
  │ Theia RPC: /services/novaade/ade
Theia backend (forked by Electron main)
  │ frozen JSON-RPC 2.0 over stdio (A3 @novaade/client-sdk)
runtime sidecar (ELECTRON_RUN_AS_NODE=1, out of process)
  │ loads <resources>/runtime/skeleton-composition/dist/index.js
A1 RuntimeCore → A2 Canon/Compile/Blob → A4 execution/review
```

The Electron main process supervises the **Theia backend** on the same learned
port and reuses the main-process security token across backend restarts. The
backend owns the **runtime sidecar** lifetime. The renderer never spawns a
process, never appends a durable event and never allocates `seq`.

### Runtime resources and argv

The package ships the real runtime at:

```
resources/runtime/runtime-host/dist/bin/sidecar.js
resources/runtime/skeleton-composition/dist/index.js
```

`scripts/stage-runtime.mjs` copies both from `packages/*/dist` and records their
SHA-256 digests in `resources/runtime/manifest.json`. `electron-builder.yml`
ships only `resources/runtime`.

The sidecar argv is the normative one:

```
<electron.exe> <resources>/runtime/runtime-host/dist/bin/sidecar.js
  --storage-root <userData>/novaade/projects/<key>
  --canon-dir    <storage-root>/canon
  --blob-dir     <storage-root>/blobs
  --project-root <opened project>
  --project <slug> --task <taskId> --branch <branchId>
  --composition <resources>/runtime/skeleton-composition/dist/index.js
  --subscription-queue 512 --max-frame-bytes 1048576
```

The application fails closed when either resource is absent. `--provider` is
never passed: there is no default network provider, and no credential appears in
argv, environment, events, logs, or storage paths.

Lifetime: stdio EOF is the primary parent-lifetime signal (shutdown closes
stdin; a backend crash closes the pipe). The stdout pipe is always drained by the
A3 client and is never paused as flow control. A replacement sidecar is spawned
only after the previous child has exited, so one project never has two writers.

### Storage

Canon and blobs live outside the opened project, under Electron userData:

```
<userData>/novaade/projects/<storageKey(projectId)>/{canon,blobs}
```

The tool-confined project root cannot reach Canon frames, the writer lease, or
content blobs. `<project>/.novaade` is refused.

## Layout

```
apps/ade/
  packages/ade-shell/src/
    common/contracts.ts      frozen 2.0.0 wire-type projection (parity-tested)
    common/view-model.ts     pure run/approval/unresolved reducer
    common/rpc.ts            shell-only Theia RPC surface
    common/e2e-build.ts      compile-time E2E flag (committed false)
    node/runtime/
      client-sdk-adapter.ts  the ONLY runtime wire adapter (A3 SidecarClient)
      host.ts                supervision, one subscription, command envelopes
      storage.ts             external production storage layout
      resources.ts           packaged real-runtime resource resolution
    node/e2e/                E2E-only control surface + real-composition loop
    node/server.ts           Theia backend service, per-connection sessions
    node/review-service.ts   A4 ReviewService review source
    browser/                 shell widget, Theia editor/dialog/terminal adapters
    electron-main/           same-port backend supervisor (isolated)
  scripts/                   build, stage, package, verify, packaged smoke
  evidence/                  packaged results and screenshots
```

There is no test runtime in this tree.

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

`window.__novaadeE2E` exists only when the package was built with
`npm run build:e2e` **and** launched with `NOVAADE_E2E=1` +
`NOVAADE_E2E_ROOT`. A normal build (`npm run build:prod`) compiles
`E2E_BUILD = false` and can never install it. See
`docs/integration/SHELL_INTEGRATION.md`.

## Theia internal API risk

The app uses deep Theia imports (electron-main application, RPC proxy/connection
providers, file dialog, DiffUris, InMemoryResources, TerminalService, ReactWidget).
They are isolated in `browser/theia-adapters.ts`, `browser/client.ts` and
`electron-main/`. A Theia upgrade requires re-checking the token behavior, the
protected backend-supervision methods, `createWindowUri`, and the diff/editor
APIs. The accepted gate's `TOKEN_ADAPTER.md` checklist still applies.
