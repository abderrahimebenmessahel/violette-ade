# Nova ADE — Theia walking skeleton

A Theia 1.77.1 / Electron 45.4.1 desktop shell around the frozen NOVAADE runtime
contract 2.0.0. The shell talks to one out-of-process runtime sidecar over the
frozen JSON-RPC 2.0 stdio protocol. It is a walking skeleton: one project, one
task, sequential runs, one active run, and exactly `read` / `write` / `edit` in
the agent tool surface.

**Not production software.** No signing, auto-update, installer branding, MCP,
browser preview, vector database, remote development, multi-agent orchestration,
or agent bash exists here. A1–A4 are not integrated yet; the packaged tests use
a clearly labelled deterministic **test-only** runtime.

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
npm run build:extension
npm run build:electron:prod
npm run package:win          # unsigned dist-release2/win-unpacked
npm run verify:unsigned
npm run verify:no-gate-hacks
npm run test:unit            # 34 unit/integration tests
npm run test:packaged        # 8 packaged scenarios
npm run check:prereqs
```

Theia's build needs its native addons (`drivelist`, `native-keymap`,
`@theia/ffmpeg`, `keytar`, `node-pty`). The normal build path requires Visual
Studio 2022 Build Tools with the C++ workload and Windows SDK 10.0.26100.0.
`scripts/prepare-native.mjs` refuses to fabricate prebuilt substitutes.

**Local package evidence caveat.** This host has no Visual Studio/SDK. The
unsigned package in `evidence/` was produced with the real Electron-45 PE
addons already compiled by the accepted desktop gate, copied into this app's
`node_modules` as build cache. `prepare:native` was not run; the standard native
toolchain path remains unproven for this app until CI runs it. No `Module._load`
patch, fake native binary, drivelist shim, or runtime fallback exists.

## Process model

```
renderer (Theia frontend)
  │ Theia RPC: /services/novaade/ade
Theia backend (forked by Electron main)
  │ frozen JSON-RPC 2.0 over stdio
runtime sidecar (ELECTRON_RUN_AS_NODE=1, out of process)
```

The Electron main process supervises the **Theia backend** on the same learned
port and reuses the main-process security token across backend restarts. The
backend owns the **runtime sidecar** lifetime. The renderer never spawns a
process, never appends a durable event and never allocates `seq`.

### Runtime sidecar configuration

The shell fails closed unless a sidecar entry point exists. Resolution order:

1. `NOVAADE_RUNTIME_SIDECAR` (absolute path; used by the packaged tests)
2. `<resources>/runtime/novaade-runtime.js` (A3/A4 production slot)
3. `<executable dir>/resources/runtime/novaade-runtime.js`
4. `<cwd>/runtime/novaade-runtime.js`

The documented argv shape is:

```
<sidecar.js> --dir <projectRoot> --project <slug> --task <taskId> --branch <branchId>
```

The child receives `ELECTRON_RUN_AS_NODE=1` when launched from Electron and
`NOVAADE_PARENT_PID` identifying the owning backend. A3 must exit the sidecar
when that parent dies; the test runtime implements the same watchdog.

### Test-only runtime

`test-runtime/novaade-test-runtime.cjs` is deterministically scripted from
tokens in the user message (`[write]`, `[race]`, `[unknown]`, `[stale]`,
`[cancel]`). It is packaged under `resources/test-resources/`, never under the
production runtime slot, and is selected only by an explicit environment
variable in `scripts/packaged-smoke.mjs`. It is not evidence about A1–A4.

## Layout

```
apps/ade/
  packages/ade-shell/src/
    common/contracts.ts      frozen 2.0.0 wire-type projection (parity-tested)
    common/view-model.ts     pure run/approval/unresolved reducer
    common/rpc.ts            shell-only Theia RPC surface
    node/runtime/
      client-sdk-adapter.ts  the ONLY runtime wire adapter (A3 integration point)
      host.ts                supervision, one subscription, command envelopes
      json-lines.ts          RPC framing
    node/server.ts           Theia backend service, per-connection sessions
    node/review-service.ts   ReviewSource boundary (A4 integration point)
    browser/                 shell widget, Theia editor/dialog/terminal adapters
    electron-main/           same-port backend supervisor (isolated)
  test-runtime/              TEST-ONLY sidecar
  scripts/                   build, package, verify, packaged smoke
  evidence/                  packaged results and screenshots
```

## Safety behavior implemented

- Approval is bound to `(toolCallId, proposalHash)` and the proposal's
  `baseContentHash`; the card shows the full hashes. `APPROVAL_MISMATCH` and
  stale/unknown rejects are surfaced, never auto-retried.
- A `tool.outcome_unknown` is task-scoped. The mandatory resolution panel shows
  the target path, base/planned/observed hashes, pre-image ref and temp-file
  presence, and says explicitly that cancellation does not resolve it.
- Reads and cancellation remain available while a run is blocked; mutating
  approvals and provider turns are refused by the runtime.
- A successful write/edit is described as **"committed in the running system"**
  with the honest `directorySync` result. There is no power-loss durability
  claim.
- The Theia user terminal is separate from agent execution; the agent surface is
  `read` / `write` / `edit` only.

## A3/A4 integration points

- **A3:** replace the body of `createRuntimeClientSdk` in
  `client-sdk-adapter.ts` with `@novaade/client-sdk`. Keep the exported
  `RuntimeClientSdk` interface and every call site unchanged. The sidecar must
  implement the frozen `initialize`/`command`/`subscribe`/`unsubscribe`/`ping`/
  `shutdown` methods, `novaade/event` notifications, and seq continuity across
  restart.
- **A4:** supply a `ReviewSource` that returns exact pre-image and post-image
  text for a completed/failed/unknown tool call. The frozen RPC has no blob-read
  method; the shell deliberately does not read Canon. Until A4 supplies it, the
  UI reports review data as unavailable (except under the test runtime).
- **A1/A3:** confirm who issues `command.tool.execute` after a user approval.
  This shell issues it after a successful `command.tool.decide(approve)`. If the
  runtime auto-executes, this becomes a duplicate execute and must be reconciled
  in the integration adapter.

## Theia internal API risk

The app uses deep Theia imports (electron-main application, RPC proxy/connection
providers, file dialog, DiffUris, InMemoryResources, TerminalService, ReactWidget).
They are isolated in `browser/theia-adapters.ts`, `browser/client.ts` and
`electron-main/`. A Theia upgrade requires re-checking the token behavior, the
protected backend-supervision methods, `createWindowUri`, and the diff/editor
APIs. The accepted gate's `TOKEN_ADAPTER.md` checklist still applies.

See [A5_THEIA_INTEGRATION.md](../../docs/implementation/A5_THEIA_INTEGRATION.md)
for results, non-claims, and CONTRACT_ISSUE items.
