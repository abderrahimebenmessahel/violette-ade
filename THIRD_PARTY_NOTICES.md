# Third-Party Notices — Violette ADE

Violette ADE is MIT-licensed (see [`LICENSE`](LICENSE)). This file records the
upstream projects and dependency families used by the repository, their
licenses, and exactly what Violette ADE added or modified. It was verified
against the repository, the committed lockfiles and the installed dependency
trees on 2026-12-23.

Violette ADE does **not** modify any third-party package source. Project code is
the MIT-licensed code in this repository (`@violette/*`, `apps/ade`, `tests`,
`scripts`). The only reference-only third-party source in the tree is the
unmodified Polycode npm tarball described below, which is excluded from every
build, dependency graph and runtime.

## 1. Polycode — conceptual origin of Canon and Compile

| Field | Value |
|---|---|
| Project | Polycode (Polylogic AI) |
| Upstream repository | <https://github.com/polylogicai/polycode> (returned 404 on 2026-12-11; see `vendor/polycode-reference/SOURCE.json`) |
| Published package | `@polylogicai/polycode@2.0.0-rc.0` — <https://www.npmjs.com/package/@polylogicai/polycode> |
| License | MIT — Copyright (c) 2026 Andrew Salvo / Polylogic AI |
| Reference copy | `vendor/polycode-reference/` (unmodified extraction of the pinned npm tarball, with upstream `LICENSE` and `README.md`) |
| Project-added metadata | `vendor/polycode-reference/SOURCE.json` and `vendor/polycode-reference/REFERENCE_ONLY.md` accompany the unmodified extraction |

### What we added or modified

- **Conceptual origin only.** Polycode is the conceptual origin of the Canon
  (append-only, hash-chained session record) and Compile (bounded, deterministic
  context-packet assembly) ideas used in Violette ADE. Those concepts were
  **reimplemented** from scratch for the frozen runtime contract `2.0.0`.
- **No code copied or adapted.** No Polycode source was copied or adapted into
  `@violette/canon`, `@violette/compile`, `@violette/blob-store`, the runtime
  packages, the desktop application, or any other project code. The reuse
  decision (`REIMPLEMENT`) and the module-by-module characterization report are
  recorded in [`docs/implementation/A2_CANON_COMPILE.md`](docs/implementation/A2_CANON_COMPILE.md)
  and [`docs/adr/ADR-0001-polycode-pivot.md`](docs/adr/ADR-0001-polycode-pivot.md).
- **Unmodified reference tarball.** The 132 files extracted from the pinned
  `@polylogicai/polycode@2.0.0-rc.0` tarball under `vendor/polycode-reference/`
  are unmodified; the SHA-512/SHA-1 digests, file count and provenance are in
  `vendor/polycode-reference/SOURCE.json`. The reference tree is not a workspace
  package, not a dependency edge, and not imported, built, bundled, executed or
  shipped. Static guards and verification scans enforce that no production code
  imports it (`packages/conformance/src/security/guard.ts`,
  `packages/verification/src/security.ts`).
- **Characterization tests only.** `packages/canon/test/reference-characterization.test.ts`
  executes or reads the reference copy to record upstream behavior and asserts
  that Violette ADE rejects that behavior; it is test-only and not a product
  dependency.

### Polylogic AI research papers (CC BY 4.0)

The Polylogic AI research papers listed below are cited for conceptual context
only. No paper text, figures, or data are reproduced in this repository. The
papers are published under the Creative Commons Attribution 4.0 International
license (CC BY 4.0, <https://creativecommons.org/licenses/by/4.0/>):

1. **Engine, Rules, and Canon** (2026-04-14) — <https://doi.org/10.5281/zenodo.19571656>
2. **Executed Result for the RCC n=30 Preregistered Protocol** (2026-04-14) — <https://doi.org/10.5281/zenodo.19581035>
3. **Polycode v1 Release Report** (2026-04-15) — <https://doi.org/10.5281/zenodo.19600249>
4. **Compile: A Fourth Primitive for Canon-Keeping AI Agents** (2026-04-15) — <https://doi.org/10.5281/zenodo.19600251>

## 2. Eclipse Theia — desktop shell framework

| Field | Value |
|---|---|
| Project | Eclipse Theia 1.77.1 (<https://github.com/eclipse-theia/theia>) |
| License | `EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0` (Violette ADE uses it under EPL-2.0) |
| Packages used | `@theia/core`, `@theia/editor`, `@theia/electron`, `@theia/ffmpeg`, `@theia/filesystem`, `@theia/monaco`, `@theia/monaco-editor-core`, `@theia/preferences`, `@theia/process`, `@theia/terminal`, `@theia/workspace`, and `@theia/cli` (build-time), plus their transitive `@theia/*` dependencies |

### What we added or modified

- **Theia is an unmodified dependency.** No Eclipse Theia package source is
  vendored, patched, or modified in this repository. The packages are installed
  from npm at the exact pinned versions in `apps/ade/package.json`.
- **We added our own Theia extension:** `@violette/ade-shell` in
  `apps/ade/packages/ade-shell` (`src/browser`, `src/common`, `src/node`,
  `src/electron-main`, `e2e/`, `test/`). It contributes the task console,
  approval/review surfaces, browser-preview UI adapter, Theia RPC service
  `/services/violette/ade`, a custom read-only `violette-review` resource
  scheme served through Theia's `InMemoryResources`, editor/file-dialog/terminal
  adapters, and the Theia frontend/backend/electron-main extension modules.
- **We added our own Electron integration:** `apps/ade/electron-builder.yml`,
  `apps/ade/package.json`, `apps/ade/scripts/*`, `apps/ade/esbuild.mjs`, and the
  generated Theia Electron main/backend/frontend wiring. The app is packaged
  unsigned for Windows with Electron 45.4.1.
- **Deep imports from `@theia/*/lib/...`** (the extension uses Theia's internal
  module paths; those are not a semver-stable public façade and must be
  re-checked on every Theia upgrade):

```text
@theia/application-package/lib/application-props
@theia/core/lib/browser/diff-uris
@theia/core/lib/browser/frontend-application
@theia/core/lib/browser/frontend-application-contribution
@theia/core/lib/browser/messaging/service-connection-provider
@theia/core/lib/browser/messaging/ws-connection-source
@theia/core/lib/browser/opener-service
@theia/core/lib/browser/shell/application-shell
@theia/core/lib/browser/widget-manager
@theia/core/lib/browser/widgets/react-widget
@theia/core/lib/common/command
@theia/core/lib/common/event
@theia/core/lib/common/message-service
@theia/core/lib/common/messaging/handler
@theia/core/lib/common/messaging/proxy-factory
@theia/core/lib/common/resource
@theia/core/lib/common/uri
@theia/core/lib/common/window
@theia/core/lib/electron-browser/messaging/electron-ipc-connection-source
@theia/core/lib/electron-common/electron-token
@theia/core/lib/electron-main/electron-main-application
@theia/core/lib/electron-main/messaging/electron-connection-handler
@theia/core/lib/node/backend-application
@theia/core/lib/node/backend-global
@theia/filesystem/lib/browser/file-dialog/file-dialog
@theia/filesystem/lib/browser/file-dialog/file-dialog-service
@theia/terminal/lib/browser/base/terminal-service
```

## 3. Electron and desktop runtime families

All runtime npm packages below are used unmodified. Native addons (`node-pty`,
`keytar`, `drivelist`, `native-keymap`, `@theia/ffmpeg`) are compiled from the
unmodified npm package sources for Electron 45.4.1 with standard `node-gyp` /
Electron headers by `apps/ade/scripts/prepare-native.mjs`; there are no source
patches, fake binaries, or prebuilt substitutes in the normal build path.

| Project / family | Version in this repo | License (verified) | Link | What Violette ADE added or modified |
|---|---|---|---|---|
| Electron | `45.4.1` | MIT | <https://github.com/electron/electron> | Unmodified runtime dependency. We added the app main-process integration, Theia Electron integration and unsigned packaging config; no Electron source changes. The packaged app ships Electron's `LICENSE.electron.txt` and `LICENSES.chromium.html` (which covers Electron's bundled Chromium and Node.js). |
| Monaco / `@theia/monaco-editor-core` | `@theia/monaco-editor-core@1.108.201`, `@theia/monaco@1.77.1` | MIT (`@theia/monaco-editor-core`); Theia EPL-2.0/GPL+Classpath (`@theia/monaco`) | <https://github.com/microsoft/vscode> | Unmodified transitive dependencies used through `@theia/monaco` for editor and diff views; no source changes. |
| xterm.js | `xterm@5.3.0`, `xterm-addon-fit@0.8.0`, `xterm-addon-search@0.13.0`, `xterm-addon-webgl@0.16.0` | MIT | <https://github.com/xtermjs/xterm.js> | Unmodified transitive dependencies of `@theia/terminal`; no source changes. |
| node-pty | `1.2.0-beta.12` | MIT | <https://github.com/microsoft/node-pty> | Unmodified dependency; native addon compiled from source for Electron 45.4.1 in CI; packed via `asarUnpack`. |
| keytar | `7.9.0` | MIT | <https://github.com/atom/node-keytar> | Unmodified dependency; used by the sidecar secret boundary to read provider credentials from the OS keychain (service `violette.ade.provider`); native addon compiled from source. |
| drivelist | `12.0.2` | **Apache-2.0** (verified from its `package.json`; the milestone text said MIT, the package is Apache-2.0) | <https://github.com/balena-io-modules/drivelist> | Unmodified dependency; native addon compiled from source. |
| native-keymap | `2.5.0` | MIT | <https://github.com/microsoft/node-native-keymap> | Unmodified dependency; native addon compiled from source. |
| `@theia/ffmpeg` | `1.77.1` | `EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0` | <https://github.com/eclipse-theia/theia> | Unmodified Theia package; its native `ffmpeg.node` addon is compiled from source for Electron 45.4.1 and included because Theia requires it at runtime. |
| Ajv | `8.17.1` (workspace test closure) and `6.15.0`/`8.20.0` (transitive in the app build closure) | MIT | <https://github.com/ajv-validator/ajv> | Unmodified. Used by schema tests and transitively by build/MCP dependencies; no source changes. |
| Zod | `4.6.7` (root/MCP closure) and `3.25.76` (app transitive closure) | MIT | <https://github.com/colinhacks/zod> | Unmodified transitive dependency of the MCP SDK and build tooling; no source changes. |
| `@modelcontextprotocol/sdk` | `1.32.3` | MIT | <https://github.com/modelcontextprotocol/typescript-sdk> | Unmodified direct dependency of `@violette/mcp-adapter`; `violette-mcp` uses only MCP over stdio and the local Automation API. |

### Complete dependency closures

The lockfile-verified inventories list every resolved package and license:

- [Desktop app closure (windows-installed; 618 production + 368 dev entries)](docs/third-party/ADE_DEPENDENCY_LICENSE_INVENTORY.md)
- [Root workspace / test tooling closure](docs/third-party/WORKSPACE_DEPENDENCY_LICENSE_INVENTORY.md)
- [MCP adapter runtime closure (93 packages)](packages/mcp-adapter/DEPENDENCY_LICENSE_INVENTORY.md)

Notes from the inventories (all unmodified; disclosed for completeness):

- The Eclipse Theia packages are the only EPL-2.0/GPL+Classpath-licensed
  dependencies in the runtime closure (17 production entries).
- `jschardet@2.3.0` is LGPL-2.1+ and is a transitive dependency of `@theia/core`.
- `dompurify` is dual-licensed `(MPL-2.0 OR Apache-2.0)`.
- `@vscode/codicons@0.0.45` is CC-BY-4.0; `argparse@2.0.1` is Python-2.0.
- `buffers@0.1.1` (transitive via `unzipper` -> `binary`) publishes no license
  field in its npm metadata and ships no LICENSE file. It is listed as
  `NO LICENSE FIELD` in the desktop inventory for review.
- Development-only tools (not shipped): TypeScript 5.9.3 (Apache-2.0), esbuild
  0.28.2/0.25.12 (MIT), Playwright Core 1.66.0 (Apache-2.0), Electron Builder
  26.18.0 (MIT), `@types/*` (MIT). See the workspace inventory.

## 4. Verification

- The repository has no vendored third-party source other than the unmodified
  Polycode reference tarball; production packages are scanned to reject imports
  of that tree and undeclared network/process surfaces.
- License expressions and versions above were read from the installed package
  metadata and the committed lockfiles, not from assumptions. `drivelist` is
  Apache-2.0 even though the milestone template listed it as MIT.
- If a dependency is updated, regenerate the three inventory files from the new
  lockfile/`node_modules` and re-check this file before release.
