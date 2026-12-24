# Violette ADE

## Upstream attribution

Violette ADE is an independent implementation. The original projects, their
licenses, and exactly what this repository added or modified:

| Upstream | Link | License | What we added or modified |
|---|---|---|---|
| **Polycode** (Polylogic AI) | <https://github.com/polylogicai/polycode> (npm `@polylogicai/polycode@2.0.0-rc.0`) | MIT | Conceptual origin of the Canon and Compile ideas; **no Polycode code is copied or adapted** — the runtime is reimplemented. The unmodified MIT npm tarball is retained reference-only at `vendor/polycode-reference/` with its `LICENSE` and `SOURCE.json`, and is not imported, built, or shipped. The Polylogic AI research papers are cited under CC BY 4.0 in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). |
| **Eclipse Theia** | <https://github.com/eclipse-theia/theia> | `EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0` (used under EPL-2.0) | Unmodified dependency (1.77.1). We added our own Theia extension (`apps/ade/packages/ade-shell`), Electron integration (`apps/ade`), and build/package scripts. The deep imports and exact added files are listed in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). |
| **Electron and runtime dependencies** | <https://www.electronjs.org/>, <https://github.com/microsoft/vscode>, <https://github.com/xtermjs/xterm.js>, <https://github.com/microsoft/node-pty>, <https://github.com/atom/node-keytar>, <https://github.com/balena-io-modules/drivelist>, <https://github.com/microsoft/node-native-keymap>, <https://github.com/ajv-validator/ajv>, <https://github.com/colinhacks/zod>, <https://github.com/modelcontextprotocol/typescript-sdk> | MIT / Apache-2.0 / EPL-2.0 as listed per package in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) | Unmodified dependencies; no source patches. Native addons are compiled from the unmodified npm sources for Electron 45.4.1. Full lockfile-verified inventories are in [`docs/third-party/`](docs/third-party/). |

Violette ADE is a pre-1.0 project. It was renamed to its current name before
1.0, so wire identifiers changed with the rename; contract semantic versions
remain `2.0.0` / RPC `2.0` / Canon `2.0.0`, and no compatibility with
pre-rename local data is provided. See [`docs/decisions/RENAME_ERRATUM.md`](docs/decisions/RENAME_ERRATUM.md)
and [`docs/decisions/RENAME_INVENTORY.md`](docs/decisions/RENAME_INVENTORY.md).

## What is Violette ADE?

A local-first agentic development environment: an Eclipse Theia desktop shell
over an out-of-process runtime sidecar with a frozen, versioned wire contract.
The runtime records every durable event in a single-writer Canon, gates mutating
tools behind explicit approvals, and gives each task its own Git worktree,
storage and sidecar process.

### Features

- **Desktop shell:** Eclipse Theia 1.77.1 on Electron 45.4.1 with a multi-task
  shell, task list, transcript, approval cards, review/diff views and an
  integrated terminal.
- **Frozen runtime contract 2.0.0:** JSON-RPC 2.0 over stdio (`violette/*`
  methods), durable event envelopes, command/run/tool state machines, a
  crash-detectable Canon format (`VIOLETTE-CANON-FRAME 2`) and content-addressed
  blobs.
- **Local-first provider boundary:** explicit OpenAI-compatible provider
  configuration with OS-keychain credentials, no default network egress, and a
  deterministic local provider that exists only in the designated E2E build.
- **Multi-task isolation:** one sidecar per task, per-task Git worktrees and
  Canon/blob storage under `<userData>/violette`, branch/merge/archive/removal
  policies and Automation API 1.1 task scoping.
- **Per-task browser preview:** sandboxed Electron `WebContentsView` with a
  per-task in-memory session partition (`violette-preview-<hash>`), loopback-only
  default, explicit session-only HTTPS opt-in, element picker and bounded
  excerpt context.
- **Automation and MCP surfaces:** the canonical Automation API (local named
  pipe / Unix socket) with `violette-automation` CLI and `violette-mcp` stdio
  adapter (read-only tools by default; E2E control profile gated).
- **Verification harness:** frozen conformance kit, real-composition
  conformance/integration, security/performance profiles, packaged Windows E2E
  and a deterministic wire-neutrality gate.

### Architecture

```text
apps/ade (Electron main + Theia shell)
  renderer: @violette/ade-shell extension (Theia RPC /services/violette/ade)
  backend:  Theia backend (supervises one runtime sidecar per task)
               │ frozen JSON-RPC 2.0 over stdio (@violette/client-sdk)
               ▼
  runtime sidecar (out of process)
    @violette/runtime-host → @violette/skeleton-composition
      A1 @violette/runtime-core   (agent loop, provider boundary, cancellation)
      A2 @violette/canon, @violette/compile, @violette/blob-store
      A4 @violette/execution, @violette/review
```

| Workspace | Role |
|---|---|
| `packages/contracts` | Frozen contract 2.0.0 types, schemas and pure helpers |
| `packages/conformance`, `packages/conformance-adversarial` | Frozen executable conformance kit and adversarial regression suite |
| `packages/runtime-core` | Agent loop, run/tool lifecycle, provider boundary |
| `packages/canon`, `packages/compile`, `packages/blob-store` | Canon storage, Compile packet assembly, content-addressed blobs |
| `packages/runtime-host` | Sidecar process entry, JSON-RPC 2.0 transport, durable subscription delivery |
| `packages/execution`, `packages/review` | Confined filesystem tools, crash-consistent mutation protocol, review data |
| `packages/skeleton-composition` | Real A1–A4 composition and A6 conformance target |
| `packages/client-sdk` | Typed client for the runtime sidecar |
| `packages/automation-api` | Local Automation API 1.1 client, protocol and CLI |
| `packages/mcp-adapter` | MCP stdio adapter over the Automation API |
| `packages/verification` | A6 verification CLI and wire-neutrality gate |
| `apps/ade` | Electron + Theia desktop application, extension and packaging |
| `tests` | Unit, real-composition integration, and packaged E2E verification cases |

### Quick start

Requirements: Node `22.24.0` and npm `10.9.9` (pinned in `package.json`,
`.node-version` and `.nvmrc`). The packaged desktop app also requires Windows
and, for a standard native-toolchain build, Visual Studio 2022 Build Tools with
the C++ workload plus Windows SDK `10.0.26100.0`.

```bash
# Repository workspace (runtime packages, conformance kit, verification)
npm ci --no-audit --no-fund
npm run typecheck
npm run build

# Desktop application (separate npm workspace)
cd apps/ade
npm ci --ignore-scripts --no-audit --no-fund
node node_modules/electron/install.js     # fetch pinned Electron 45.4.1
npm run check:prereqs
npm run prepare:native                    # compiles native addons (standard toolchain)
npm run build:prod
npm run package:win                       # unsigned dist-release2/win-unpacked/Violette ADE.exe
```

The normal package has no automation token, no E2E control surface
(`window.__violetteE2E` is absent) and no deterministic provider. See
[`apps/ade/README.md`](apps/ade/README.md) for the process model, storage
layout, E2E build variant and packaging details.

### Build and test

```bash
# From the repository root (Node 22.24.0 / npm 10.9.9)
npm run clean:install        # clean install + npm ci
npm run typecheck            # all workspaces
npm run build                # all workspaces
npm run test:unit            # A6 unit tests
npm run test:conformance     # frozen 2.0.0 suites: 71 + 30 tests
npm run test:conformance-2.1 # contract 2.1.0 command-tool suite: 22 tests
node packages/verification/dist/cli/verify.js --only conformance --mode real --reporter human
node packages/verification/dist/cli/verify.js --only integration --mode real --reporter human
node scripts/wire-neutrality.mjs
npm run verify:security

# Desktop shell tests
cd apps/ade && npm run test:unit
```

Packaged verification uses an unsigned normal package and a separately built
designated E2E package (`npm run build:e2e` + `npm run package:win`); set
`VIOLETTE_NORMAL_APP` and `VIOLETTE_PACKAGED_APP` to their executables. The CI
workflow `.github/workflows/walking-skeleton-verification.yml` runs the standard
Windows toolchain path, the verification suites and the packaged jobs.

### Documentation index

- Contracts and conformance: [`docs/contracts/`](docs/contracts/) (index:
  [`README.md`](docs/contracts/README.md)), including contract 2.0.0
  [`CONTRACTS.md`](docs/contracts/CONTRACTS.md) and frozen contract 2.1.0
  [`CONTRACTS_2_1_0.md`](docs/contracts/CONTRACTS_2_1_0.md)
- Architecture decisions: [`docs/adr/`](docs/adr/) (ADR-0001 … ADR-0006) and
  [`docs/decisions/`](docs/decisions/)
- Implementation notes: [`docs/implementation/A1_RUNTIME_CORE.md`](docs/implementation/A1_RUNTIME_CORE.md)
  through [`A6_VERIFICATION.md`](docs/implementation/A6_VERIFICATION.md)
- Integration and verification: [`docs/integration/`](docs/integration/)
  (`RUNTIME_COMPOSITION.md`, `AUTOMATION_API.md`, `MCP_ADAPTER.md`,
  `PRODUCT_LOOP.md`, `REAL_PROVIDER.md`, `PREVIEW_*.md`,
  `MT_*.md`, `VERIFICATION_HARDENING.md`)
- Release history: [`RELEASE_NOTES.md`](RELEASE_NOTES.md)
- Rename record: [`docs/decisions/RENAME_INVENTORY.md`](docs/decisions/RENAME_INVENTORY.md),
  [`docs/decisions/RENAME_ERRATUM.md`](docs/decisions/RENAME_ERRATUM.md)
- Contribution and security: [`CONTRIBUTING.md`](CONTRIBUTING.md),
  [`SECURITY.md`](SECURITY.md)
- Licensing: [`LICENSE`](LICENSE), [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md),
  [`docs/third-party/`](docs/third-party/)

### License

Violette ADE's own code is licensed under the MIT License — see
[`LICENSE`](LICENSE) (Copyright (c) 2026 Violette ADE contributors). Upstream
projects and dependencies are used under their own licenses; see
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) and the dependency inventories
under [`docs/third-party/`](docs/third-party/).
