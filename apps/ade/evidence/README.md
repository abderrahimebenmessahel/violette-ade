# Packaged evidence — real A1–A4 runtime

`shell-integration-<timestamp>.json` plus the screenshots under
`runs/<timestamp>-<scenario>/` are produced by `npm run test:packaged` against the
unsigned `dist-release2/win-unpacked/Nova ADE.exe`.

- **Runtime:** the real A1–A4 composition. The package ships
  `resources/runtime/runtime-host/dist/bin/sidecar.js` and
  `resources/runtime/skeleton-composition/dist/index.js`; the sidecar loads that
  composition module exactly as documented in
  `docs/integration/RUNTIME_COMPOSITION.md`.
- **What is proven:** the packaged shell supervises the real sidecar, consumes
  real Canon events, executes exactly one approved mutation, renders A4 review
  data, recovers from backend and sidecar loss, replays the transcript, and hosts
  the real model → tool loop in a designated E2E build.
- **What is not proven:** signing, power-loss durability, an external provider,
  live token streaming over the sidecar (no producer exists), or a standard
  native-toolchain rebuild on this host.

The former `packaged-*.png` files and `packaged-smoke.json` were produced against
the **test-only** runtime that preceded this integration. They were deleted so
they cannot be read as evidence about A1–A4.

The package on this host was built with real Electron-45 native addons from the
accepted desktop gate's build cache because this host has no Visual Studio/SDK.
See `../README.md` and `docs/integration/SHELL_INTEGRATION.md` §10.

Screenshots show the packaged renderer: the launch state, the approval card with
full proposal/base hashes, the Monaco review diff, the two-window race, backend
and sidecar restart, and the user terminal.
