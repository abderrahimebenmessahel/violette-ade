# Violette ADE Automation API 1.0

- **Package:** `@violette/automation-api` (`packages/automation-api`)
- **Protocol version:** `1.0` (`AUTOMATION_API_VERSION`)
- **Transport:** local named pipe (Windows) / local Unix domain socket (fallback)
- **Status:** canonical API for deterministic, sanitized inspection and E2E test control
- **Baseline:** `954e859`

The Automation API is the canonical programmatic surface over the **real** Violette ADE application. The TypeScript client and CLI are the primary consumers; a
future MCP server is intended to be only a thin adapter over this package. It is
not a second runtime path: every product action travels

```text
automation client / CLI
  → Theia backend automation adapter (apps/ade/.../node/automation)
  → AdeBackendServer → real A3 client (@violette/client-sdk)
  → real out-of-process sidecar (A1–A4 composition)
```

The automation client and adapter never import `RuntimeCore`, never host an
in-process runtime, never allocate a durable `seq`, never append or edit Canon,
and never add provider-turn or run-completion RPC commands. There is no second
control path.

---

## 1. Transport and authentication

### 1.1 Endpoint derived from userData identity

There is no TCP listener, no public port, and no default network endpoint.

- State directory: the backend's `VIOLETTE_STATE_DIR` (Electron
  `<userData>/violette`, or an explicit `--user-data-dir <dir>` /
  `--state-dir <dir>` for the CLI).
- Local IPC identity:
  `sha256("named-pipe\0" + normalizedAbsoluteStateDir)[:32]`.
- Windows endpoint: `\\.\pipe\violette-automation-<identity>`.
- Non-Windows fallback: `<tmpdir>/violette-automation-<identity>.sock`
  (owner-only path, never a TCP port).
- Discovery hint (no secret): `<stateDir>/automation/endpoint.json` records the
  endpoint, state directory, active profile, adapter marker, pid and start time.

### 1.2 Capability token

- Generated on first enable with 32 random bytes, base64url (43 characters,
  ~256 bits), at `<stateDir>/automation/capability-token` (owner-only mode).
- Reused across backend restarts; invalid/malformed content is replaced with a
  fresh high-entropy token when the server starts.
- The CLI reads the token file itself. There is deliberately **no** `--token`
  flag and the token is never accepted from argv or an environment variable.
- Every connection authenticates once with an `authenticate` request. The
  server compares SHA-256 digests with `crypto.timingSafeEqual`. A missing or
  wrong token returns a stable error and closes the connection (fail closed).
- The token never enters logs, endpoint metadata, responses, errors, evidence,
  Canon rows, events, or screenshots. All server-side free text redacts the live
  token and common credential patterns. The server never logs request bodies.

### 1.3 Framing

Newline-delimited JSON over the local pipe, hard-capped at 1 MiB per frame.
Requests carry `{ v: "1.0", id, method, params }`; responses carry
`{ v, id, ok, result | error }`; subscriptions push
`{ v, type: "event", subscriptionId, event }` notifications. Errors have the
stable shape `{ code, message, retryable }`. Invalid frames, unknown API
versions, and unauthenticated requests fail closed.

### 1.4 Disabled by default

Automation is off unless explicitly requested at launch:

| Launch mode | Gate |
|---|---|
| disabled (default) | no `VIOLETTE_AUTOMATION` flag/env → no token, no pipe, no endpoint record |
| read-only diagnostics | `VIOLETTE_AUTOMATION=read-only` (or `--violette-automation=read-only`) in a normal build |
| E2E control | designated E2E build (`E2E_BUILD === true`, produced only by `apps/ade/scripts/build-e2e.mjs`) **and** runtime `VIOLETTE_E2E=1` + E2E root **and** `VIOLETTE_AUTOMATION=e2e` |

A read-only launch in the normal package never registers control handlers. The
normal artifact contains only the normal-build `e2e-control.ts` stub (returns
`null`) and has no control method names or fault adapter. The E2E template is
copied over that stub only by `build-e2e.mjs`.

---

## 2. Profiles and method/scope table

Two security profiles exist:

- **`read-only`** — available in a normal package when explicitly enabled at
  launch. Diagnostics and subscriptions only.
- **`e2e`** — available only in the designated E2E build with both build-time
  and runtime gating. Includes all read-only methods plus E2E control methods.

`getStatus().profile`, the `authenticate` hello, and `methods` report the active
surface. In the read-only profile every non-read-only method (including unknown
names) is rejected with `METHOD_FORBIDDEN` without side effects.

### Read-only diagnostics (both profiles)

| Method | Scope | Description / safe result |
|---|---|---|
| `getStatus` | `automation:read` | Runtime state, backend/sidecar PIDs, contract/protocol versions, provider summary, task counts, active profile/methods. |
| `getProviderStatus` | `automation:read` | Sanitized provider settings (no `SecretRef`, credential handle, API key, or URL credentials/query/fragment) plus runtime provider summary; `configured` reflects a saved configured provider or an active explicit runtime provider (for example the designated E2E provider). |
| `getTask` | `automation:read` | Sanitized task projection: runs, tool metadata, pending approvals, unresolved outcomes, optional batch diagnostics. No raw events/content. |
| `getRun` | `automation:read` | Run detail by `runId`: run state, provider turn summaries (request/message hashes, iteration, status, sanitized provider error code/reason/status), tools, approvals, batches, sanitized errors, bounded sanitized events. |
| `listEvents` | `automation:read` | Page events after `afterSeq` (`limit`, optional `runId`/`types`), ascending `seq`, sanitized payloads, `hasMore`/`nextAfterSeq`. |
| `subscribe` | `automation:read` | Register a server-pushed event subscription after `afterSeq` with optional `runId`/`types` filters; replay then live delivery. |
| `unsubscribe` | `automation:read` | Remove one subscription on the connection. |
| `getReview` | `automation:read` | Review metadata always. Bounded, redacted before/after/diff content only when `includeContent: true` (64 KiB cap per field). |
| `getRuntimeProcesses` | `automation:read` | Explicit backend PID and sidecar PID/state/liveness plus process list. |
| `getRecentErrors` | `automation:read` | Recent sanitized error entries (provider/run/tool failures and unresolved outcomes) joined with provider/tool/batch metadata, newest first, plus runtime connection state. |
| `waitForEvent` | client-side helper | **Not an IPC method.** Built over `subscribe`; accepts a JS predicate, timeout, and `AbortSignal`. Deterministic server-push, no polling, no fixed sleeps. |

### E2E-only control methods (`e2e` profile, designated E2E build only)

Every control method maps to an existing product backend operation; none adds a
wire command, appends an event, or allocates a seq.

| Method | Params | Product operation |
|---|---|---|
| `startTask` | `{ message, objective? }` | `AdeBackendServer.startRun` → `command.task.start` |
| `cancelRun` | `{ reason? }` | `AdeBackendServer.cancelRun` → `command.run.cancel` |
| `decideTool` | `{ toolCallId, proposalHash, decision: "approve"\|"deny", reason? }` | `AdeBackendServer.decideToolOnly` → `command.tool.decide` (decision only; separate execute) |
| `executeTool` | `{ toolCallId, proposalHash }` | `AdeBackendServer.executeTool` → `command.tool.execute` |
| `reconcileTool` | `{ toolCallId, resolution: "applied"\|"not_applied", decisionId, note? }` | `AdeBackendServer.reconcileTool` → `command.tool.reconcile` |
| `restartSidecar` | `{}` | `AdeBackendServer.restartRuntime` → real host stop/start with the same lifecycle queue |
| `restartBackend` | `{}` | Responds, then exits the backend process; the Electron supervisor restarts it with the same learned port and state directory (same capability token) |
| `armNamedFault` | `{ name, trigger?: "after-response"\|"next-command" }` | Explicit E2E fault adapter only. Currently `sidecar.crash` (kills the live sidecar PID after the response so host restart/recovery can be observed). Unknown names return `FAULT_UNKNOWN`. |

Control responses are `AutomationControlOutcome`: `{ ok, commandId, replayed,
result, error, runId }` with only allowlisted scalar result fields. A failed
product command is returned as `ok: false` with a sanitized error; transport and
profile violations fail the request with a stable error code.

### Stable error codes

Automation/protocol codes: `AUTOMATION_DISABLED`, `AUTOMATION_UNAVAILABLE`,
`API_VERSION_UNSUPPORTED`, `AUTH_REQUIRED`, `AUTH_FAILED`, `MESSAGE_INVALID`,
`MESSAGE_TOO_LARGE`, `METHOD_NOT_FOUND`, `METHOD_FORBIDDEN`, `INVALID_PARAMS`,
`SUBSCRIPTION_BACKPRESSURE`, `TIMEOUT`, `ABORTED`, `CONNECTION_FAILED`,
`FAULT_UNKNOWN`, `INTERNAL_ERROR`,
plus the frozen product `VioletteError` codes (for example `RUN_NOT_FOUND`,
`TOOL_NOT_FOUND`, `TOOL_ALREADY_FINISHED`, `APPROVAL_MISMATCH`,
`RUN_NOT_FOUND`, `PROVIDER_FAILED`).

---

## 3. Sanitization contract

Responses distinguish runtime state (`runtime.state`), backend/sidecar PIDs
(`runtime.backendPid`, `runtime.sidecarPid`), run/tool states (`phase`),
provider error code/reason/status, provider/tool/batch metadata, and timestamps
and sequence numbers.

Allowed in responses:

- Event envelope: `seq`, `eventId`, `type`, `schemaVersion`, project/task/run
  IDs, command/causation/correlation IDs, timestamp, `canonRef`.
- Provider metadata: `providerId`, `model`, request/message hashes, iteration,
  byte/frame counts, finish reason, provider tool-call IDs.
- Provider errors: sanitized `code`, `message`, `retryable`, `reason`,
  `status`, and sanitized tool/batch references.
- Tool metadata: tool names, target path, phases, proposal/base/post hashes,
  proposal ref, pre-image ref, blob hashes/byte counts, bounded read/patch
  summaries, projection status/hashes/byte counts/redaction labels.
- Batch metadata when the backend exposes it (or when present in event payloads):
  `batchId`, order/index/count, call count, per-call provider tool-call ID, tool
  name, arguments hash (`argumentsHash`), `argumentsBytes`, runtime tool-call
  ID, status, error code/reason. Raw arguments are never included.
- Review metadata always; bounded redacted review content (<= 64 KiB per field)
  only when `includeContent: true`.

Never exposed:

- API keys, `SecretRef` values/handles, authorization headers, bearer tokens,
  passwords, URL credentials/query strings/fragments.
- Raw provider response bodies (`provider.message_completed.text` is replaced
  with metadata + `textOmitted: true`).
- Raw tool arguments (`tool.proposed` carries `argumentsOmitted: true` and
  `argumentsBytes`), raw file content, unbounded tool-result projections
  (`tool.result_projected.summary` is omitted), raw user messages
  (`user.message` exposes `textHash` + `bytes`), raw session summaries.
- Unbounded history: `listEvents` is paginated (max 1000), `getRun` events
  default to 200 (max 1000), review content capped at 64 KiB.
- Unknown/future event types return an empty sanitized payload rather than raw
  fields.
- Free text (error messages, notes, reasons, objectives) is redacted for the
  live capability token, `sk-...`, `Bearer`/`Authorization`, `api_key=`,
  `token=`, `secret=`, `password=` and URL credentials/query strings, then
  bounded.

---

## 4. CLI

`violette-automation` is the package bin (`packages/automation-api/dist/cli.js`).
Every data command writes JSON to **stdout** only; sanitized error JSON
(`{ "error": { code, message, retryable } }`) goes to **stderr** only. The CLI
reads the capability token from the state directory; it never accepts `--token`
on the command line. Without `--state-dir`, `--user-data-dir` or
`VIOLETTE_STATE_DIR`, the CLI looks for a packaged-app state directory with a
capability token at `%APPDATA%\Violette ADE\violette` or
`%APPDATA%\violette-ade\violette` before falling back to `~/.violette/ade`.

Exit codes:

| Code | Meaning |
|---|---|
| `0` | success |
| `2` | usage error |
| `3` | automation unavailable/disabled or connection failed |
| `4` | authentication required/failed |
| `5` | domain/method error (forbidden, invalid params, run/tool not found, …) |
| `6` | wait timed out or was aborted |

Examples:

```bash
# State directory is VIOLETTE_STATE_DIR, ~/.violette/ade, or:
violette-automation status --state-dir D:\app-userdata\violette --json
violette-automation status --user-data-dir D:\app-userdata --json

violette-automation run <runId> --json
violette-automation events --after <seq> --json
violette-automation errors --json
violette-automation wait-event --type run.failed --timeout 30000 --json

violette-automation provider --json
violette-automation task --json
violette-automation review <toolCallId> --json            # metadata only
violette-automation review <toolCallId> --content --json  # bounded safe content
violette-automation processes --json

# E2E build/profile only (read-only servers return METHOD_FORBIDDEN):
violette-automation start-task --message "Update review-target.txt" --json
violette-automation decide-tool --tool-call-id <id> --proposal-hash <hash> --decision approve --json
violette-automation execute-tool --tool-call-id <id> --proposal-hash <hash> --json
violette-automation wait-event --type run.completed --after <seq> --timeout 30000 --json
violette-automation restart-sidecar --json
violette-automation restart-backend --json
violette-automation arm-fault --name sidecar.crash --json
```

`wait-event` accepts `--type` (repeatable), `--run <runId>`, optional
`--after <seq>`, and `--timeout <ms>` (default 30000). Without `--after` it
captures the current task head first, so events committed between head capture
and subscription are replayed rather than lost. Waiting is driven by server
event notifications; there is no polling loop or fixed sleep.

### Programmatic client

```ts
import { AutomationClient } from "@violette/automation-api";

const client = await AutomationClient.connect({ stateDir: "D:\\app-userdata\\violette" });
try {
  const status = await client.getStatus();
  const events = await client.listEvents(-1);
  const failed = await client.waitForEvent({
    predicate: event => event.type === "run.failed",
    timeoutMs: 30_000,
  });
  void status; void events; void failed;
} finally {
  client.close();
}
```

The client exposes typed wrappers for all methods plus `subscribe()` (async
iterator / `waitFor(predicate, { timeoutMs, signal })`) and `waitForEvent({
 predicate, afterSeq?, timeoutMs?, signal?, runId?, types? })`. The same
`@violette/automation-api/server` subpath provides the IPC server core and
sanitizers used by the Theia adapter.

---

## 5. Theia backend adapter and build separation

- `apps/ade/packages/ade-shell/src/node/automation/automation-service.ts` binds
  as a `BackendApplicationContribution`. It resolves the launch gate, builds an
  `AutomationReadBackend` over `AdeBackendServer.automationSnapshot()`,
  `providerSettings.getSettings()`, `getReview()` and `onDurableEvent()`, and
  starts the IPC server in the state directory.
- `AdeBackendServer.automationSnapshot()` is read-only observation; the only
  server change for events is an observer set notified when a durable event is
  already committed/broadcast. No Canon write and no seq allocation exists in
  the adapter.
- `src/node/automation/e2e-control.ts` in committed source is a stub returning
  `null`; it contains no control methods or fault adapter. The designated E2E
  build (`apps/ade/scripts/build-e2e.mjs`) copies
  `e2e/node/automation/e2e-control.ts` over it, sets `E2E_BUILD = true`, builds
  and restores the normal stub afterwards. The E2E template marks the bundle
  with `__violetteAutomationE2E`.
- Artifact inspection (`packages/verification/src/security.ts`,
  `inspectAutomationArtifactMarkers`) verifies the normal production package
  contains `violette-automation-adapter-readonly` and never
  `__violetteAutomationE2E` or E2E-only control markers (`armNamedFault`,
  `restartBackend`, `restartSidecar`, `sidecar.crash`), while the designated E2E
  package contains both markers. The automation client/CLI package is a
  build-time devDependency of the app (so the normal app.asar does not ship it);
  packaged tests additionally compare both `app.asar` files and exercise the
  normal read-only and E2E control profiles end to end.

### Tests

- `tests/unit/automation-protocol.test.ts` — disabled-by-default/fail-closed
  auth, timing-safe/wrong token rejection, read-only rejection of every control
  method, build/runtime profile gating, sanitization of secrets/raw text/tool
  arguments/URL credentials/review bounds, deterministic event wait/timeout/
  abort, CLI JSON/exit-code contract.
- `tests/unit/automation-real-sidecar.test.ts` — real A3 sidecar + designated
  E2E composition spawned over stdio; E2E control methods drive
  `startTask → tool.proposed → decideTool → executeTool → run.completed`, and
  the automation projection matches real stored Canon rows.
- `tests/unit/automation-surface.test.ts` — static no-RuntimeCore/no-TCP checks,
  normal-stub/E2E-template separation, build wiring, artifact marker analysis.
- `tests/e2e/automation.ts` — packaged cases: disabled default, E2E launch
  gate refused by a normal build, normal-package read-only diagnostics
  (including CLI), E2E control flow through the real app/sidecar with sanitized
  diagnostics and Canon verification, sidecar crash/restart, `restartBackend`
  replay, and packaged artifact separation.

---

## 6. Future MCP mapping (not implemented yet)

The canonical API is intentionally MCP-agnostic. A future MCP server should be
a **thin adapter** over `@violette/automation-api` (client + protocol) with no
second runtime path, no direct sidecar spawning, and no new product commands.
Sketch:

| MCP tool | Automation method(s) | Notes |
|---|---|---|
| `violette_status` | `getStatus`, `getRuntimeProcesses` | Include profile/build flags in tool description. |
| `violette_provider_status` | `getProviderStatus` | Sanitized output only. |
| `violette_task` | `getTask` | Sanitized task snapshot. |
| `violette_run` | `getRun` | Pass `runId`; events bounded. |
| `violette_events` | `listEvents` | Pagination via `afterSeq`/`limit`. |
| `violette_errors` | `getRecentErrors` | Sanitized errors only. |
| `violette_wait_event` | client `waitForEvent` | Predicate built from `types`/`runId` filters over `subscribe`; timeout/abort support. |
| `violette_review` | `getReview` | Metadata by default; content only via explicit opt-in. |
| `violette_start_task`, `violette_cancel_run`, `violette_decide_tool`, `violette_execute_tool`, `violette_reconcile_tool`, `violette_restart_sidecar`, `violette_restart_backend`, `violette_arm_fault` | matching control methods | Register/expose only when the connected server reports the `e2e` profile and the tool is enabled for the designated E2E build; surface `METHOD_FORBIDDEN` unchanged otherwise. |

Mapping rules for the future adapter:

1. Reuse `@violette/automation-api` protocol types/client; do not re-implement
   framing, auth, sanitization, or event waiting.
2. Keep the same read-only vs E2E tool separation; never expose control tools
   from a read-only/normal launch.
3. Never return raw provider bodies, tool arguments, file content, credentials,
   or tokens; pass through the API's sanitized results and errors verbatim.
4. Wait using `waitForEvent`/`subscribe` (server push); no screenshot or UI
   polling.
5. Report the connection profile and error codes in tool results; an MCP client
   connecting to a disabled app should receive the stable fail-closed error.
