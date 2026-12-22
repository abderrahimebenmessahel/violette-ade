# Throwaway probes for the 2.1.0 command-tool proposal

This directory is an adversarial-review artifact, not a package and not
production code.

Run from the repository root:

```bash
node packages/conformance-command-proposal/probe.mjs
```

The probe loads the frozen 2.0.0 schemas from
`packages/contracts/schemas/v2/` with the Ajv copy already installed in
`packages/conformance/node_modules/ajv`, and validates concrete 2.0.0/2.1.0
boundary documents. It also checks frozen source assertions and the
line-ending-sensitive schema manifest digest.

Interpretation at design branch `docs/agent-command-v0.5.0-design`:

- 20 checks run; 18 pass and 2 fail intentionally to make proposal defects
  visible:
  1. The proposal quotes the LF/git-blob SHA-256 of `schemas/v2/index.json`
     (`a8da6464…8cf5c`), while a Windows `core.autocrlf=true` working tree
     hashes to `57265d42…e12f`, which is what
     `tests/fixtures/wire-neutrality-baseline.json` records;
     `wire-neutrality.ts` hashes raw working-tree bytes.
  2. The current `SidecarServer` `command.task.start` dispatch does not
     forward the envelope `schemaVersion` to `RuntimeCore.startTask`, so the
     proposed run-scoped version has no current wiring path.
- The proposed `schemas/v2.1/` set does not exist at this design commit, so the
  probe cannot validate actual v2.1 cross-file references, conditionals, or
  dispatch. That is an explicitly listed unverified item in
  `docs/decisions/COMMAND_CONTRACT_REVIEW.md`.
