---
name: factory
description: Dispatch a factory round — N simulated users against a rubric, aggregated into Bateson-level findings.
when_to_use: Before a public release, to systematically probe the product with N parallel personas and fix substrates.
allowed-tools: [read_file, bash]
model: default
effort: medium
context: fork
agent: default
hooks: []
paths: []
disable-model-invocation: false
user-invocable: true
---

# Factory — parallel persona dispatch (forward declaration)

The Factory primitive dispatches N simulated users against a product surface in parallel, grades each run on a rubric, and aggregates the findings into Bateson-level categories (L0 reflex bug, L1 policy gap, L2 substrate miss, L3 frame mismatch). The runner itself is delivered in Phase 9; this skill is the forward-declared trigger so `/factory` resolves to a clear description.

## What to do (Phase 9 surface)

1. Parse `$ARGS`. Expected form: `<surface> [N=12] [rubric=default]`. Example: `/factory polylogicai.com N=20 rubric=launch-qa`.
2. Load the named rubric (default = the 12-dimension launch QA rubric).
3. Fork N subagents, each with a distinct persona. Run each against the surface. Collect structured results.
4. Aggregate into Bateson levels. Promote the top 3 findings per level to issue candidates.
5. Write the round to `ops/factory-rounds/<ts>.json` for later diffing.

## Current behavior (Phase 3 stub)

Until the Phase 9 runner lands, this skill prints the planned matrix (surface, rubric, N) and explains that the runner is not yet wired. No round is dispatched. Use the Phase 9 release to actually run a round.

## Don't

- Don't run partial rounds that can't be aggregated.
- Don't confuse factory with witness — factory probes externally, witness verifies internally.

## Arguments

`$ARGS` — `<surface> [N=12] [rubric=default]`.
