# Packaged evidence — A5 walking skeleton

`packaged-smoke.json` and the screenshots are produced by
`npm run test:packaged` against the unsigned `dist-release2/win-unpacked/Nova ADE.exe`.

- **Runtime:** deterministic **test-only** sidecar packaged at
  `resources/test-resources/test-runtime/`. It is not A1–A4 and is never the
  default runtime.
- **What is proven:** the packaged Theia/Electron shell, its UI, its backend
  lifecycle supervision, and its frozen-RPC adapter work against that test
  runtime.
- **What is not proven:** real Canon, Compile, provider, tool mutation,
  A1–A4 composition, signing, power-loss durability, or native standard-
  toolchain rebuilds.

The package on this host was built with real Electron-45 native addons from the
accepted desktop gate's build cache because this host has no Visual Studio/SDK.
See `../README.md` §Native build and
`../../docs/implementation/A5_THEIA_INTEGRATION.md` §3.1.

The screenshots show the real packaged renderer, including the approval card
with full proposal/base hashes, the Monaco review diff, and the two-window race.
