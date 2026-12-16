# Packaged evidence — real A1–A4 runtime

`shell-integration-<timestamp>.json` plus the screenshots under
`runs/<timestamp>-<scenario>/` are produced by `npm run test:packaged` against the
unsigned `dist-release2/win-unpacked/Nova ADE.exe`.

- **Runtime:** the real A1–A4 composition. The package ships
  `resources/runtime/runtime-host/dist/bin/sidecar.js`,
  `resources/runtime/skeleton-composition/dist/index.js`, and the hash-binding
  `resources/runtime/manifest.json`; the sidecar loads that composition module
  exactly as documented in `docs/integration/RUNTIME_COMPOSITION.md` and
  `docs/integration/PRODUCT_LOOP.md`.
- **What is proven:** the packaged shell supervises the real sidecar, consumes
  real Canon events, executes exactly one approved mutation, renders A4 review
  data, recovers from backend and sidecar loss, replays the transcript, and —
  in the designated E2E build with an explicit deterministic provider — drives
  the actual UI composer through the real sidecar-hosted agent loop:
  read → bounded result → write proposal → rendered approval → resumed provider
  → `provider.message_completed` + `run.completed`, with live ephemeral stream
  frames reaching the renderer. Every model-driven durable row is delivered by
  the sidecar PID, never the Theia backend.
- **What is not proven:** signing, power-loss durability, an external provider,
  a standard native-toolchain rebuild on this host, or a packaged unknown-outcome
  fault-injection case (the A6 catalog has no such case; INT-08 is the
  real-runtime reconciliation evidence).

The normal (`npm run build:prod`) package has no E2E control module and no
deterministic provider at all. `normal-build-check.json` records its hashes,
the disabled “Provider not configured” composer, the absent E2E surface, and
the clean artifact scan. The normal package directory is removed after that
check so A6 discovery sees exactly one executable (the designated E2E package).

The former `packaged-*.png` files and `packaged-smoke.json` were produced against
the **test-only** runtime that preceded this integration. They were deleted so
they cannot be read as evidence about A1–A4. The old in-process E2E model-loop
module is also deleted; `runModelLoop`, when used by the E2E harness, drives the
actual composer and real sidecar instead.

The package on this host was built with real Electron-45 native addons from the
accepted desktop gate's build cache because this host has no Visual Studio/SDK.
See `../README.md`, `docs/integration/SHELL_INTEGRATION.md` (historical), and
`docs/integration/PRODUCT_LOOP.md`.
