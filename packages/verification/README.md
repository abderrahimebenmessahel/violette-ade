Part of Violette ADE — see the [root README](../../README.md) for upstream attribution.

# `@violette/verification`

A6 verification system: workspace discovery, frozen and real-composition
conformance, integration/crash/recovery cases, packaged Windows E2E, security
profiles, performance evidence, the machine-readable manifest, and the MT-17
wire-neutrality gate. Baseline (reference fakes) and real-composition results
are reported separately; a real row is never promoted from a baseline pass.

See [`docs/implementation/A6_VERIFICATION.md`](../../docs/implementation/A6_VERIFICATION.md) and
[`docs/integration/VERIFICATION_HARDENING.md`](../../docs/integration/VERIFICATION_HARDENING.md).

## Commands

```bash
npm run -w @violette/verification build
npm run -w @violette/verification typecheck
node packages/verification/dist/cli/verify.js --help
node scripts/wire-neutrality.mjs
```
