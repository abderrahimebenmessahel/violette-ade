# Test-only runtime sidecar

This directory is **test infrastructure**, not A1–A4 production code.

`novaade-test-runtime.cjs` is a deterministic JSON-RPC 2.0 stdio runtime used by
`scripts/packaged-smoke.mjs` to exercise the packaged shell when no composed
A1–A4 runtime exists yet. It is packaged under
`resources/test-resources/test-runtime/` and is never selected by the
application unless `NOVAADE_RUNTIME_SIDECAR` points at it.

It is not a conformance target and its behavior is not evidence about the real
runtime. Its only guarantees are the ones the shell needs for the packaged
scenarios:

- frozen 2.0.0 envelopes and contiguous `seq` in a JSONL log;
- single-writer lock file with stale-PID detection;
- `initialize` / `command` / `subscribe` / `unsubscribe` / `ping` / `shutdown`;
- sequential runs, exactly one terminal run event, cancellation;
- write approval → `tool.started` → `tool.finished` / `tool.outcome_unknown`;
- stale-base rejection without a side effect;
- two concurrent decisions → one winner, one `TOOL_NOT_APPROVED`;
- restart with `runtime.restarted` and replay;
- parent-death watchdog (`NOVAADE_PARENT_PID`);
- review artifacts under `<project>/.novaade-test-review/` for the A5
  ReviewService test source.

Scenario tokens in the user message: `[write]`, `[race]`, `[unknown]`,
`[stale]`, `[cancel]`; anything else is an echo turn.

It also emits ephemeral `provider.delta` frames in `novaade/event`
notifications. The frozen contract defines the frame type but not a distinct
delivery method; this is recorded as a CONTRACT_ISSUE in the A5 report and is
not a claim about A3's transport.
