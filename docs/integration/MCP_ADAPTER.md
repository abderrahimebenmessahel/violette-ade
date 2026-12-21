# NOVAADE MCP Adapter

- **Package:** `@novaade/mcp-adapter` (`packages/mcp-adapter`)
- **Version:** `0.2.0` (Automation API protocol `1.1`)
- **Bin:** `novaade-mcp` (`packages/mcp-adapter/dist/bin.js`)
- **Transport:** MCP over stdio (client spawns `novaade-mcp` as a child process)
- **Backend:** the existing NOVAADE Automation API 1.1 (local named pipe; Unix
  domain socket fallback)
- **Baseline:** `walking-skeleton-v0.3.0`
- **Status:** developer/automation surface — **not shipped inside the Nova ADE
  desktop application**

The MCP adapter is a thin interop layer over the canonical Automation API. It
does not add a second control path, does not modify product runtime, app source,
contracts, or schemas, and does not bypass the Automation API. Every tool call
travels the same path as the CLI and programmatic client:

```text
MCP client
  → MCP over stdio (novaade-mcp child process)
  → @novaade/automation-api AutomationClient
  → local named pipe / Unix socket derived from the app state directory
  → Theia backend automation adapter
  → AdeBackendServer → real A3 client (@novaade/client-sdk)
  → real out-of-process sidecar (A1–A4 composition)
```

The adapter never imports `RuntimeCore`, never hosts a runtime, never allocates
a durable `seq`, never writes or edits Canon, and never opens a TCP listener or
network connection. It reads no token itself and accepts no token argument; the
canonical `AutomationClient` reads
`<stateDir>/automation/capability-token` using the same state-directory
discovery as `novaade-automation`.

---

## 1. Running the adapter

```bash
# Build the workspace (compiles all packages, including the adapter bin).
npm run build

# Run over stdio (normally spawned by the MCP client, not manually).
node packages/mcp-adapter/dist/bin.js --state-dir D:\app-userdata\novaade

# Other invocation forms:
node packages/mcp-adapter/dist/bin.js --user-data-dir D:\app-userdata
node packages/mcp-adapter/dist/bin.js --profile e2e --state-dir D:\app-userdata\novaade

# Help / version never touch stdout protocol framing:
node packages/mcp-adapter/dist/bin.js --help
node packages/mcp-adapter/dist/bin.js --version
```

### Options and state-directory discovery

| Option | Meaning |
|---|---|
| `--profile read-only` | Default. Expose only read-only diagnostics tools. |
| `--profile e2e` | Opt in to gated control tools. Effective only when the connected app also reports the `e2e` automation profile. |
| `--state-dir <dir>` | Backend state directory (absolute or resolved against cwd). |
| `--user-data-dir <dir>` | Electron user data directory; state dir is `<dir>/novaade`. |
| `NOVAADE_STATE_DIR` | Environment fallback when neither flag is given. |
| `--help`, `-h` | Print usage. |
| `--version` | Print adapter and Automation API versions as JSON. |

Discovery order matches the existing CLI: `--state-dir` / `--user-data-dir` /
`NOVAADE_STATE_DIR`, then on Windows `%APPDATA%\Nova ADE\novaade` and
`%APPDATA%\nova-ade\novaade` when they already contain
`automation/capability-token`, then `~/.novaade/ade`. There is deliberately
**no `--token` option** and no token environment variable; `--token` is
rejected with a usage error. stdout carries MCP JSON-RPC frames only; errors
and usage failures are written to stderr as sanitized JSON.

The adapter does not launch the desktop app. The app must already be running
with automation explicitly enabled (see
[`AUTOMATION_API.md`](AUTOMATION_API.md): `NOVAADE_AUTOMATION=read-only` or
`=e2e` in the designated E2E build). Tool calls open a short-lived
`AutomationClient` connection to the running app's endpoint; `tools/list`
probes the server only for `--profile e2e` (bounded to 1.5 s) to decide whether
control tools may be advertised. If the app or automation is unavailable, the
tool call returns a typed error; it does not hang.

---

## 2. Tool profiles and schemas

`tools/list` returns tools with JSON Schema (draft 2020-12) `inputSchema`
objects and MCP `annotations` (`readOnlyHint`, `destructiveHint`,
`idempotentHint`, `openWorldHint: false`). All input schemas reject unknown
arguments and validate types, enums, lengths, and numeric bounds before
connecting to the app. Validation failures return a tool error
(`INVALID_PARAMS`) and never echo caller-supplied values.

### 2.1 Read-only profile (default; always available)

These ten tools map to Automation API read-only methods. They are advertised
by default and are also available in the `e2e` profile.

| Tool | Automation API method | Arguments | Notes |
|---|---|---|---|
| `novaade_status` | `getStatus` | none | Runtime state, backend/sidecar PIDs, contract/protocol versions, provider summary, task counts, active automation profile and method list. Reports the focused/default task. |
| `novaade_provider_status` | `getProviderStatus` | none | Sanitized settings and runtime provider summary; no `SecretRef`, credential, or URL credentials/query. |
| `novaade_list_tasks` | `listTasks` | none | Sanitized task summaries and limits (task id, title, state, branch/worktree metadata, runtime slot, counters, conditions, metrics). Metadata only; no events, file content, or other task data. |
| `novaade_task` | `getTask` | `taskId` (optional string, 1–128) | Sanitized task snapshot: runs, tool metadata, pending approvals, unresolved outcomes, batch diagnostics. No raw events/content. |
| `novaade_run` | `getRun` | `taskId` (optional string, 1–128); `runId` (required string, 1–256); `eventLimit` (integer 1–1000, optional, default 200) | Run state, provider turns, tools, approvals, errors, bounded sanitized events. |
| `novaade_events` | `listEvents` | `taskId` (optional string, 1–128); `afterSeq` (integer ≥ -1, default -1); `limit` (integer 1–1000, default 200); `types` (array of 1–128 char strings, max 64); `runId` (optional string, 1–256) | Ascending `seq` pages of sanitized durable events for one task. |
| `novaade_errors` | `getRecentErrors` | `taskId` (optional string, 1–128); `limit` (integer 1–200, default 50) | Newest-first sanitized provider/run/tool failures and unresolved outcomes joined with metadata. |
| `novaade_processes` | `getRuntimeProcesses` | `taskId` (optional string, 1–128) | Backend PID and scoped-task sidecar PID/state/liveness plus observed process list. |
| `novaade_review` | `getReview` | `taskId` (optional string, 1–128); `toolCallId` (required string, 1–256); `includeContent` (boolean, default false) | Metadata only by default. `includeContent: true` is the explicit opt-in for bounded redacted before/after/diff content (64 KiB cap per field). |
| `novaade_wait_event` | client `waitForEvent` over `subscribe` | `taskId` (optional string, 1–128); `afterSeq` (integer ≥ -1, optional); `timeoutMs` (integer 0–300000, default 30000); `runId` (optional string, 1–256); `types` (array of event types, max 64) | Server-pushed task-scoped subscription with replay from `afterSeq`; no polling loop or fixed sleep. Omitting `afterSeq` captures the current task head first. Timeout returns typed `TIMEOUT`; MCP cancellation (`notifications/cancelled`) aborts the wait via `AbortSignal`. |

**Task scoping:** the seven task-scoped read-only tools (`novaade_task`,
`novaade_run`, `novaade_events`, `novaade_errors`, `novaade_review`,
`novaade_wait_event`, `novaade_processes`) accept an optional `taskId`. When
`taskId` is omitted, the adapter resolves the focused/default task reported by
`getStatus` and uses that exact task id for the call. When an explicit `taskId`
is supplied, it is forwarded unchanged; an unknown task returns the typed
`TASK_NOT_FOUND` Automation API error. Results never fall back to another task
and never mix tasks; `novaade_list_tasks` returns only sanitized task summaries.

### 2.2 Control profile (gated; `--profile e2e` only)

The adapter exposes exactly six control tools. They map only to existing
backend operations already present in the Automation API control surface. Every
control tool requires an explicit `taskId`; control operations are never
routed through an implicit default task.

| Tool | Automation API method | Arguments | Backend operation |
|---|---|---|---|
| `novaade_start_task` | `startTask` | `taskId` (required string, 1–128); `message` (required string, 1–100000); `objective` (optional string, 1–100000) | `command.task.start` |
| `novaade_cancel_run` | `cancelRun` | `taskId` (required string, 1–128); `reason` (optional string or null, max 4096) | `command.run.cancel` |
| `novaade_decide_tool` | `decideTool` | `taskId` (required string, 1–128); `toolCallId` (required string, 1–256); `proposalHash` (required string, 1–256); `decision` (`"approve"` \| `"deny"`); `reason` (optional string or null, max 4096) | `command.tool.decide` (decision only; never executes) |
| `novaade_execute_tool` | `executeTool` | `taskId` (required string, 1–128); `toolCallId` (required string, 1–256); `proposalHash` (required string, 1–256) | `command.tool.execute` (exactly one mutation) |
| `novaade_reconcile_tool` | `reconcileTool` | `taskId` (required string, 1–128); `toolCallId` (required string, 1–256); `resolution` (`"applied"` \| `"not_applied"`); `decisionId` (required string, 1–256); `note` (optional string or null, max 4096) | `command.tool.reconcile` |
| `novaade_restart_sidecar` | `restartSidecar` | `taskId` (required string, 1–128) | `AdeBackendServer.restartRuntime` (task-scoped) |

`restartBackend` and `armNamedFault` from the raw Automation API control
surface are deliberately **not** exposed by this adapter. Control tool
responses are `AutomationControlOutcome` objects as returned by the Automation
API (sanitized allowlisted result fields only).

### 2.3 Result and error envelope

Tool calls return standard MCP `CallToolResult` content:

- **Success:** `isError: false`, `structuredContent` is the sanitized
  Automation API result object (unchanged), and `content[0].text` is the JSON
  serialization of that object.
- **Failure:** `isError: true`, `structuredContent` is
  `{ "error": { "code", "message", "retryable" } }`, and `content[0].text` is
  the JSON serialization of the same object. Errors from the Automation API
  (including a read-only server's refusal, `AUTH_REQUIRED`, `AUTH_FAILED`,
  `AUTOMATION_UNAVAILABLE`, `TIMEOUT`, `RUN_NOT_FOUND`, …) are passed through
  unchanged. Local validation errors use the same typed shape with
  `code: "INVALID_PARAMS"`.
- **Unknown tool:** a JSON-RPC protocol error with code `-32602` and message
  `Unknown tool: <name>` (per MCP error handling; malformed requests/unknown
  tools are protocol errors, while input validation and API failures are tool
  result errors).

Example error result:

```json
{
  "content": [
    {
      "type": "text",
      "text": "{\"error\":{\"code\":\"METHOD_FORBIDDEN\",\"message\":\"method is not available in the read-only diagnostics profile\",\"retryable\":false}}"
    }
  ],
  "structuredContent": {
    "error": {
      "code": "METHOD_FORBIDDEN",
      "message": "method is not available in the read-only diagnostics profile",
      "retryable": false
    }
  },
  "isError": true
}
```

### 2.4 Profile gating rules

1. The adapter defaults to the `read-only` profile and advertises only the ten
   read-only tools (including `novaade_list_tasks`).
2. Control tools are advertised by `tools/list` only when **both**:
   - the adapter was launched with explicit `--profile e2e`, and
   - the connected Automation API server reports `profile: "e2e"` (and the
     method is present in its `methods` list).
3. A `tools/call` for a control tool on a default/read-only adapter is refused
   locally with `METHOD_FORBIDDEN` without connecting to the server or invoking
   any control handler. This applies to all six control tools.
4. A `--profile e2e` adapter calling a control tool against a server that
   reports `read-only` forwards the call and returns the server's typed
   `METHOD_FORBIDDEN` refusal unchanged. No control handler exists on the
   read-only server.
5. Server profile changes, app restarts, and tokens are resolved per tool call
   (except the short `tools/list` probe); a fresh connection is used each time.

Task-scoping note: task scoping is implemented by Automation API 1.1 itself.
The adapter adds the optional `taskId` argument to the seven task-scoped
read-only tools (resolving an omitted value from `getStatus`'s focused/default
task) and the required `taskId` argument to the six control tools. It adds
`novaade_list_tasks` over the existing read-only `listTasks` method. It does
not re-implement filtering, never merges task data, and never falls back across
tasks; an unknown `taskId` returns the Automation API's typed
`TASK_NOT_FOUND` error. No product, runtime, or contract changes are involved.

---

## 3. Security model and gating

- **Default deny/gating:** read-only diagnostics is the default surface.
  Control requires the explicit adapter `--profile e2e` flag **and** a server
  running the E2E automation profile (`E2E_BUILD === true`, `NOVAADE_E2E=1` +
  E2E root, `NOVAADE_AUTOMATION=e2e`). The normal app build rejects the E2E
  server profile outright.
- **No credentials in argv/logs/output:** `--token` is not accepted. The
  capability token is read from `<stateDir>/automation/capability-token` by the
  canonical `AutomationClient` and is never included in tool outputs, errors,
  stdout, stderr, or server logs. There is no Authorization header or
  `SecretRef` handling in the adapter.
- **Sanitized outputs only:** every result is produced by the Automation API
  sanitizer. The adapter does not add unsanitized fields; it forwards
  allowlisted results and typed errors verbatim. Raw provider response bodies,
  raw tool arguments, raw user messages, `SecretRef` values, API keys, bearer
  tokens, URL credentials/query strings, and unbounded file content are not
  available to tools. `novaade_review` returns metadata only unless
  `includeContent: true` is explicitly passed, which returns bounded (64 KiB
  per field) redacted content. `novaade_list_tasks` returns sanitized task
  summaries only; task-scoped reads/controls are bound to the exact requested
  task and never return another task's data.
- **No input echo:** argument validation errors name schema parameters, not
  caller values; tool outputs never echo MCP input arguments.
- **No network:** the adapter uses MCP over stdio and the Automation API's
  state-directory-derived local named pipe (Unix socket fallback) only. It
  never opens a TCP listener or connection and never imports `RuntimeCore`.
- **Unavailability and fail-closed behavior:** missing token gives
  `AUTH_REQUIRED`; malformed token gives `AUTH_FAILED`; a valid token with no
  listening endpoint gives `AUTOMATION_UNAVAILABLE`; server refusal is
  `AUTH_FAILED` without echoing either token. Connect timeout is 5 s (the
  `tools/list` profile probe is bounded to 1.5 s), normal requests use the
  Automation API request timeout (60 s), and `novaade_wait_event` bounds wait
  time to 300 s max (default 30 s) and honors MCP cancellation through
  `AbortSignal`.
- **stdout hygiene:** stdout is reserved for MCP JSON-RPC frames. Diagnostics
  and usage errors go to stderr only.
- **Not in the desktop app:** `@novaade/mcp-adapter` is a separate workspace
  package invoked as `novaade-mcp` by an MCP client. It is not a dependency of
  `apps/ade`, is not packed into `app.asar`, and the normal/E2E automation
  artifact marker checks are unchanged. It is a developer and automation
  surface, not a shippable product UI or an in-app MCP server.

---

## 4. Example MCP client configuration

The adapter is a stdio MCP server: the client launches Node with the built bin
and talks JSON-RPC over stdin/stdout. Build first with `npm run build`, and use
absolute paths on Windows. The examples below use package placeholders; replace
them with your checkout path, Node path, and state directory.

> The app must already be running with automation enabled. For a packaged app
> launched with `--user-data-dir=D:\novaade-userdata`, the automation state
> directory is `D:\novaade-userdata\novaade`; pass either
> `--user-data-dir D:\novaade-userdata` or `--state-dir
> D:\novaade-userdata\novaade`. With the app's default userData directory the
> adapter's discovery finds `%APPDATA%\Nova ADE\novaade` when a capability
> token exists there. For the E2E control profile, add `--profile e2e` and
> launch the designated E2E app build with the E2E automation gates.

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "novaade": {
      "command": "node",
      "args": [
        "D:/Nova ADE/packages/mcp-adapter/dist/bin.js",
        "--state-dir",
        "D:/novaade-userdata/novaade"
      ]
    }
  }
}
```

### Claude Code (`.mcp.json` or `claude mcp add`)

```json
{
  "mcpServers": {
    "novaade": {
      "command": "node",
      "args": [
        "D:/Nova ADE/packages/mcp-adapter/dist/bin.js",
        "--user-data-dir",
        "D:/novaade-userdata"
      ]
    }
  }
}
```

```bash
claude mcp add novaade -- node "D:/Nova ADE/packages/mcp-adapter/dist/bin.js" --state-dir "D:/novaade-userdata/novaade"
```

### Cursor (`.cursor/mcp.json` or `~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "novaade": {
      "command": "node",
      "args": [
        "D:/Nova ADE/packages/mcp-adapter/dist/bin.js",
        "--state-dir",
        "D:/novaade-userdata/novaade"
      ]
    }
  }
}
```

### VS Code (`.vscode/mcp.json`)

```json
{
  "servers": {
    "novaade": {
      "type": "stdio",
      "command": "node",
      "args": [
        "D:/Nova ADE/packages/mcp-adapter/dist/bin.js",
        "--state-dir",
        "D:/novaade-userdata/novaade"
      ]
    }
  }
}
```

### Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.novaade]
command = "node"
args = ["D:/Nova ADE/packages/mcp-adapter/dist/bin.js", "--state-dir", "D:/novaade-userdata/novaade"]
```

To enable the gated control profile for an E2E test run, add
`"--profile", "e2e"` to `args` and start the designated E2E app package with
`NOVAADE_E2E=1`, an E2E project root, and `NOVAADE_AUTOMATION=e2e`. Never add a
token to client configuration; the adapter reads the state directory's token
file itself.

---

## 5. Testing and CI

Adapter tests live in the verification workspace and run with the standard
Node test runner:

```bash
npm run build
node --test "tests/dist/unit/mcp-adapter-*.test.js"
```

- `tests/unit/mcp-adapter-protocol.test.ts` — real stdio MCP initialize
  handshake, `tools/list` read-only default and dynamic E2E gating, `tools/call`,
  unknown-tool `-32602`, invalid-argument tool errors, timeout/abort behavior,
  CLI argument/state-directory discovery and `--token` refusal.
- `tests/unit/mcp-adapter-tasks.test.ts` — two-task protocol 1.1 fixture:
  `novaade_list_tasks` sanitized summaries; task-scoped `task`, `run`,
  `events`, `errors`, `review`, `wait_event`, and `processes` for each task
  with no cross-task data; omitted `taskId` resolves to the focused/default
  task reported by `getStatus`; wrong `taskId` returns typed `TASK_NOT_FOUND`;
  read-only profile rejects all six control tools locally and at a read-only
  server; control tools require and forward an explicit `taskId`.
- `tests/unit/mcp-adapter-security.test.ts` — sanitization of every read-only
  and gated control tool output (token, secret-like values, raw provider body,
  raw tool arguments, raw file content, review metadata/content bounds),
  app-not-running, automation-disabled, missing/malformed/wrong token behavior.
- `tests/unit/mcp-adapter-real-sidecar.test.ts` — real Automation API server
  backed by the real A3 sidecar with the designated E2E composition: status,
  task, processes, `start_task` → `wait_event` → `decide_tool` →
  `execute_tool` → `wait_event` (`run.completed`), run detail, events, errors,
  and Canon-row parity.
- `tests/unit/mcp-adapter-surface.test.ts` — static checks that the adapter
  only depends on `@modelcontextprotocol/sdk` and `@novaade/automation-api`,
  never imports runtime/Canon internals, never opens sockets directly, and is
  not a dependency of the desktop app.

The verification workflow runs the adapter tests in a dedicated step after the
workspace build/unit-test step.

### Dependency and license inventory

The adapter uses the official Model Context Protocol TypeScript SDK,
`@modelcontextprotocol/sdk@1.32.3` (MIT), pinned exactly in
`packages/mcp-adapter/package.json`. The full runtime dependency closure and
license inventory is recorded in
[`packages/mcp-adapter/DEPENDENCY_LICENSE_INVENTORY.md`](../../packages/mcp-adapter/DEPENDENCY_LICENSE_INVENTORY.md)
(93 packages: MIT, ISC, BSD-2-Clause, BSD-3-Clause, plus the local
`UNLICENSED` workspace `@novaade/automation-api`).
