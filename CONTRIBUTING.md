# Contributing to Violette ADE

Thanks for your interest. Violette ADE is a pre-1.0 project; the runtime wire
contract (`2.0.0`), the conformance kit and the Canon format are versioned and
guarded by a wire-neutrality gate.

## Development setup

1. Install Node `22.24.0` and npm `10.9.9` (see `.node-version` / `.nvmrc`).
2. Run `npm ci --no-audit --no-fund` at the repository root.
3. Run `npm run typecheck`, `npm run build` and the tests relevant to your
   change:

```bash
npm run test:unit
npm run test:conformance
node packages/verification/dist/cli/verify.js --only conformance --mode real --reporter human
node packages/verification/dist/cli/verify.js --only integration --mode real --reporter human
node scripts/wire-neutrality.mjs
```

Desktop changes live under `apps/ade` (its own npm workspace); see
[`apps/ade/README.md`](apps/ade/README.md). The native-toolchain packaging path
requires Visual Studio 2022 Build Tools and Windows SDK `10.0.26100.0`; do not
introduce prebuilt native substitutes, fake binaries, or gate bypasses.

## Pull requests

- Keep changes focused and explain behavior, tests and evidence in the PR.
- Update tests/fixtures when behavior changes; never weaken an assertion to make
  a suite pass. Report a real failure instead.
- Do not modify the frozen contract/conformance surface or the wire-neutrality
  baseline for an implementation change. A contract change requires a new
  contract version, an ADR/decision record and the matching conformance updates.
- Do not import `vendor/polycode-reference` into production code or add it as a
  dependency.
- Keep secrets, personal absolute paths and credentials out of commits,
  fixtures, logs and evidence.
- Run the relevant verification commands locally and include the results.

## Commit style

Use short, imperative commits with a scope where useful (for example
`feat(preview): ...`, `fix(host): ...`, `docs: ...`, `test(mt): ...`).

## License

By contributing, you agree that your contributions are licensed under the MIT
License in [`LICENSE`](LICENSE).
