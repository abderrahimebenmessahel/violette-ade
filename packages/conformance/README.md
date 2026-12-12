# @novaade/conformance

Executable conformance kit and reference fakes for the NOVAADE runtime contracts.

## Run the self-tests

```bash
npm install
npm test
```

`npm test` runs a TypeScript check (`--noEmit`) and the Node test suite. The suite
contains 24 conformance scenarios plus schema, envelope, state-machine, JSON-RPC, and
security tests.

## Use it against a future implementation

Implement `ConformanceTarget` / `ConformanceSystem` from `src/kit/target.ts`, then:

```ts
import { runConformance } from "@novaade/conformance";

const results = await runConformance(myTarget);
```

Scenarios report `passed`, `failed`, or `skipped` with a reason. An unsupported optional
capability (crash injection, Canon-corruption hook, retention simulation, fs audit) is a
skip — never a pass.

## What is here

- `src/kit/` — target interface, harness, scenario helpers.
- `src/scenarios/` — the 24 contract scenarios with stable IDs and invariant tags.
- `src/reference/` — executable fakes: JSONL Canon, durable transport, deterministic
  provider, tool/file mutation protocol, pure Compile, and a small reference system.
- `src/security/guard.ts` — static scan for vendor imports, network egress, shell
  execution, credential environment reads, and secret-like literals.

The reference fakes are **executable specifications**, not the production runtime. They
use a local JSONL Canon and an in-process crash model so the invariants are testable.
Known limits are listed in
[`docs/contracts/CONTRACTS.md`](../../docs/contracts/CONTRACTS.md) §17.
