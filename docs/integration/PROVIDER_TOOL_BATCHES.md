# Provider Tool-Call Batches

- **Scope:** OpenAI-compatible assistant turns containing zero, one, or multiple
  ordered tool calls.
- **Wire contract:** 2.0.0 unchanged. No durable event/command type, schema,
  Canon frame, or JSON-RPC method was added or changed.
- **Authority:** the runtime serializer in `packages/runtime-core`, not a model
  hint or provider retry. `parallel_tool_calls: false` is not required for
  correctness and is not sent automatically; if a host later exposes it as an
  explicit compatibility option, it must remain opt-in and must not retry a
  request after a provider rejects the parameter.

## 1. Bounded turn representation

The OpenAI-compatible decoder reads every streamed `tool_calls[index]` fragment
into one assistant turn, orders calls by their provider `index`, validates all
of them, and only then exposes them to the runtime as ordered
`tool_call` frames. A malformed, anonymous, duplicate-id, disallowed, or
over-limit call fails the turn before any proposal or execution.

- **Maximum calls per assistant batch:** `MAX_PROVIDER_BATCH_TOOL_CALLS = 8`
  (`packages/runtime-core/src/provider/batch.ts`, re-exported by
  `@violette/runtime-core`).
- Exceeding the bound fails with `PROVIDER_FAILED`, sanitized reason
  `batch_too_large`, before any tool proposal or filesystem side effect.
- The existing `RunPolicy.maxToolIterations` limit still bounds provider turns.
  One assistant batch is one provider turn; its calls are processed inside that
  turn rather than consuming extra provider turns.
- Each call preserves:
  - provider order (`order`, 0-based after sorting by provider index),
  - `providerToolCallId`,
  - tool name (`read` / `write` / `edit`),
  - SHA-256 of the compact serialized arguments (`argumentsHash`),
  - serialized argument byte count (`argumentsBytes`).
- Raw arguments and provider response bodies are never written to Canon,
  durable events, diagnostics, or logs.

## 2. Serial execution and one outstanding runtime tool

Calls are processed strictly sequentially in provider order. At most one
runtime tool call is outstanding at a time: call `N+1` is not proposed until
call `N` reaches a terminal tool state.

- Each provider call receives its own fresh runtime `toolCallId`; the provider
  id remains metadata on `tool.proposed` (`origin: "provider"`,
  `providerToolCallId`).
- `read` is policy-approved by the tool gateway inside the loop.
- Every `write`/`edit` gets its own proposal and separate user approval.
- No concurrent tool execution or parallel proposal path exists.
- Cross-file mutations execute deterministically in provider order: earlier
  calls complete before later calls are proposed, approved, or executed.

## 3. Conflict safety

Before any call in a batch is proposed, the runtime checks all mutating calls
(`write`/`edit`) for duplicate normalized project paths.

- Paths are normalized with `normalizeProjectPath` (backslashes, `.`, repeated
  separators); Windows comparisons are case-insensitive after NFC
  normalization, other platforms compare the normalized path exactly.
- A duplicate fails the run before any mutation from that batch with
  `PROVIDER_FAILED`, sanitized details
  `{ reason: "conflicting_batch_mutations", firstOrder, secondOrder }`.
- A read targeting a path that another call mutates is not a conflict; it still
  runs in provider order under the one-outstanding-tool rule.

## 4. Correct OpenAI-compatible message semantics

The runtime retains the complete assistant batch in its in-memory loop session.
It does **not** issue the next completion request after only a subset of results.

When every call in the batch reaches an acceptable terminal result, the next
provider request contains, in order:

1. the original assistant message (`content` plus the complete ordered
   `tool_calls` array with provider ids, names, and serialized arguments);
2. one `role: "tool"` result per call in provider order, each with the matching
   `tool_call_id` (the provider id) and its bounded/redacted projection.

The assistant `tool_calls` batch metadata is a runtime-internal provider
message extension used only by the OpenAI-compatible HTTP serializer. It is not
part of a frozen JSON schema and is never serialized to Canon, durable events,
RPC, logs, diagnostics, or evidence.

## 5. Approval pause/resume

When a `write`/`edit` call reaches `awaiting_approval`:

- the whole batch pauses;
- no later call in the batch is proposed or executed;
- no next provider completion is requested;
- `runAgentLoop` returns `status: "awaiting_approval"` for that tool.

`command.tool.decide` records the decision only; `command.tool.execute` performs
the single approved mutation. After exactly one successful execute, the same
driver session resumes the same batch, projects the result, and advances to the
next call. Multiple writes in one batch therefore produce separate approval
pauses and exactly one execute per approved write. No new provider turn or
duplicate driver is started during resume.

## 6. Denial, failure, cancellation, and unknown outcomes

- **Denial:** the denied tool transitions to `denied`; no `tool.result_projected`
  or other fake result is created; all later calls are marked `not_executed` and
  never proposed/executed; no next provider request is made. The run is not
  completed (existing single-call denial semantics are unchanged).
- **Definitive tool failure:** for a batch of more than one call, the failed
  call's truthful result is projected for audit, all later calls are marked
  `not_executed`, the batch stops, and the run fails through the existing
  `provider.failed` + `run.failed` channel with the tool's typed error. A single
  failed call keeps the existing single-call behavior (project the failed result
  and continue the loop).
- **Cancellation:** cancellation stops the current call and all later calls; no
  later proposal/execution and no next provider request occurs. Cancellation
  intent is recorded before the first await so a tool returning concurrently
  cannot advance the batch.
- **`outcome_unknown`:** blocks the task through the existing `run.blocked`
  transition; all later calls are marked `not_executed`, no result is fabricated
  for them, and the driver stops without requesting another completion.
- No new durable run/tool/provider event types or terminal states are used.

## 7. Sanitized batch diagnostics

`RuntimeCore.providerBatchDiagnostics()` returns a bounded (last 64) in-memory
array of `ProviderBatchDiagnostic` objects. `RealConformanceSystem` also
exposes `providerBatchDiagnostics()` for the automation/test surface.

Each diagnostic contains only metadata:

- `batchId`, `runId`, `providerId`, `model`, provider-turn `iteration`,
  `requestHash`, `callCount`, batch `status`, `failureCode`, `failureReason`;
- per call: `order`, `providerToolCallId`, `toolName`, `argumentsHash`,
  `argumentsBytes`, runtime `toolCallId`, call `status`, `resultStatus`,
  sanitized `errorCode`/`errorReason`.

It never contains raw arguments, target paths, assistant text, response bodies,
credentials, Authorization headers, or SecretRef handles. Diagnostics are
ephemeral and are not replayed after restart.

## 8. Recovery limitation (accepted)

Batch membership and the assistant `tool_calls` message are in-memory loop
state. They are not durable Canon rows. On a process crash or restart:

- the runtime never reconstructs or blindly resumes unprocessed calls of an
  interrupted batch;
- recovery reconciles an in-flight mutation only through the existing durable
  tool protocol (`tool.started` / evidence / `outcome_unknown` /
  reconciliation), and may leave the run `blocked` or running without a driver;
- a restarted runtime starts no driver for an already-active run, and
  reconstructs conversation history from durable user/assistant text only
  (AGENT-6). Tool-result projections and batch membership are not replayed;
- the operator can reconcile any unknown mutation or cancel the stale run before
  starting a new run. No provider request is issued from unprocessed batch calls
  after restart.

This is the accepted recovery limitation for batch turns; correctness does not
depend on retrying or guessing which calls were already processed.

## 9. Verification coverage

Real-composition tests (`packages/skeleton-composition/test/provider-batches.test.mjs`)
use a local OpenAI-compatible mock server and the real A1–A4 composition for:
two ordered reads, read+write approval pause/resume, two distinct write
approvals, same-path conflict rejection, batch-size failure before side effects,
cancellation during a batch, denial, definitive failure, `outcome_unknown`,
crash with unprocessed calls, and secret/raw-argument hygiene.

Provider unit tests (`packages/runtime-core/test/provider-http.test.ts`) cover
ordered multi-call stream parsing, the batch-size error frame, and standard
assistant `tool_calls` serialization before ordered tool results.
