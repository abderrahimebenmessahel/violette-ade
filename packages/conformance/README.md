Part of Violette ADE — see the [root README](../../README.md) for upstream attribution.

# @violette/conformance

Executable conformance kit and reference fakes for the Violette ADE `2.0.0` runtime
contracts.

## Run the self-tests

```bash
npm install
npm test
```

`npm test` runs a TypeScript check (`--noEmit`) and the Node test suite. The suite
contains 46 conformance scenarios plus schema, envelope, state-machine, JSON-RPC, Canon
framing, and security tests (71 tests total on this branch).

## Use it against a future implementation

Implement `ConformanceTarget` / `ConformanceSystem` from `src/kit/target.ts`, then:

```ts
import { runConformance } from "@violette/conformance";

const results = await runConformance(myTarget);
```

Scenarios report `passed`, `failed`, or `skipped` with a reason. An unsupported optional
capability (crash injection, Canon-corruption hook, retention simulation, fs audit,
symlinks, Canon repair, the agent loop) is a skip — never a pass.

## What is here

- `src/kit/` — target interface, harness, scenario helpers, framed-row fabrication.
- `src/scenarios/` — 46 contract scenarios with stable IDs and invariant tags. The
  former adversarial findings are normative scenarios here: sequential runs, the
  cancellation/completion race, task-scoped unresolved outcomes, re-entrant
  reconciliation, crashed reads, Canon repair, lease override, backpressure, byte-ranged
  reads, link policy, the model-driven agent loop, real child-process JSON-RPC, and
  Compile attestation/budget.
- `src/reference/` — executable fakes: framed Canon with lease/repair, bounded transport,
  deterministic provider with tool calls, tool/file mutation protocol, pure Compile,
  runtime attestation, a small reference system, a JSON-RPC stdio server, a sidecar entry,
  and a spawn-based client.
- `src/security/guard.ts` — static scan for vendor imports, network egress, shell
  execution, credential environment reads, and secret-like literals. The one
  `node:child_process` import is the process-boundary client; a test asserts `shell:
  false` and a fixed executable.

The reference fakes are **executable specifications**, not the production runtime. They
use a local framed branch and an in-process crash model so the invariants are testable.
Known limits are listed in
[`docs/contracts/CONTRACTS.md`](../../docs/contracts/CONTRACTS.md) §18.
