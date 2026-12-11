# Polycode Dependency Map

Source: `@polylogicai/polycode@2.0.0-rc.0` npm tarball, SHA-512 `6amPCqmqf5ENugVyScP9QMTg4fpcWbZ86UIbR8uP/zG65eaIHqLRKkc4kXMa2pYSHrLXJhMUL82eMhfBcriTvA==`, gitHead `1c62e5d61ee970ba5197693a4dba1497fd4d6d20`, MIT. See `SOURCE.json` for why the Git repository was unavailable.

All paths below are under `spikes/polycode-runtime/vendor/polycode/`. Line numbers refer to the pinned tarball. Evidence IDs (`P2`, `P7`, etc.) refer to `spikes/polycode-runtime/artifacts/tmp/<test>/result.json` and `artifacts/results.json`.

## 1. CLI coupling

| Surface | Size | Coupling |
|---|---:|---|
| `bin/polycode.mjs` | 1,354 lines, 26 imports | Interactive REPL, argument parsing, onboarding, key flow, renderer, slash commands, session lifecycle, memory distillation, optional sync. Imports `AgenticLoop`, `createCanon`, `compilePacket`, `createRenderer`, `dispatchSlash`, hooks, settings, classifier, substrate router, deploy, hosted client. |
| `bin/polycode-mcp.mjs` | 543 lines, 11 imports | A second, non-REPL surface. Exposes `run_agent_turn`, `get_canon_tail`, `replay_turn`, `generate_site` over JSON-RPC/stdio. Calls `AgenticLoop` with `onEvent: () => {}`; no event stream, no tool injection, no permission gate, no cancellation. A 120 s `Promise.race` timeout returns an error but does not stop the run. |
| `lib/repl-ui.mjs` | 312 lines | ANSI renderer for phases/tool calls; imported by `bin/polycode.mjs`, `lib/onboarding.mjs`, `lib/slash-commands.mjs`. Not needed by a programmatic runtime. |
| `lib/slash-commands.mjs` | 594 lines | REPL commands (`/replay`, `/key`, `/mode`, ...); imports replay, intent, key-store, sync, bootstrap, learning. |

**Conclusion:** the reusable runtime is not the CLI. `AgenticLoop` can be imported directly (P2), but `bin/polycode.mjs` is a UI/session owner that should become an adapter over the runtime rather than the runtime itself.

## 2. Global state and singletons

| Kind | Location | Impact |
|---|---|---|
| Module-level permission mode | `lib/permission-modes/index.mjs` (`let _currentMode`; `currentMode`/`setMode`) | `runTurn` defaults to this singleton. Per-call `permissionMode` overrides it, so a host can avoid the singleton only by always passing the field. |
| Default hook dispatcher | `lib/hooks/dispatcher.mjs` (`getDefaultDispatcher`) | `AgenticLoop` calls `getDefaultDispatcher()` internally; no constructor injection. |
| Anthropic key cache | `lib/inference-router.mjs` (`ANTHROPIC_KEYS_CACHE`) | First call freezes key discovery for the process. |
| Kernel-event queue/consent | `lib/kernel-events-adapter.mjs` | Module-level `pending`, consent files under `~/.polycode/`. Default disabled; `emitKernelEvent` is a no-op without consent. |
| `process.env` | 19 modules (`static-analysis.json`) | `GROQ_API_KEY`, `ANTHROPIC_API_KEY`, `POLYCODE_MODEL`, `POLYCODE_CWD`, `POLYCODE_CANON_FILE`, `POLYCODE_PROXY_URL`, `POLYCODE_MCP_TIMEOUT_MS`, etc. |
| `homedir()` | 20 modules | `~/.polycode/` for canon, secrets, memory, notebook, hooks, wiki cache, kernel consent, install id. |
| `process.cwd()` fallbacks | 24 modules | Compiler, context builder, permission modes, witness checks, tools. Explicit `cwd` arguments exist on the main paths but not everywhere. |
| Console logger | `lib/agentic.mjs` constructor (`this.logger = logger || console`) | Injectable via constructor, but most code does not use it. |
| Global `fetch` | Tools, falsification witness, sync, hosted client | Network calls are not behind an injected transport. `falsification` calls Wikipedia on every commitment (claim text). |

**Conclusion:** a clean runtime needs an explicit `RuntimeOptions` object (provider, cwd, fs, process runner, event sink, cancellation token, permission policy, clock, home directory) and must stop reading `process.env`/`homedir()` in library code.

## 3. Provider coupling

- `lib/agentic.mjs` constructs `new Groq({ apiKey })` inside `runTurn` and `runChatTurn`; `groq-sdk` is imported at module top.
- `lib/compiler.mjs` imports `@anthropic-ai/sdk` and constructs `new Anthropic({ apiKey })` inside `selectRelevantRows` only if keys exist.
- `lib/polycode-hosted-client.mjs` defaults to `https://polylogicai.com/api/polycode/inference` when no Groq key is present.
- Model IDs and fallback chains are constants in `lib/agentic.mjs`; retries (`INFERENCE_RETRY_ATTEMPTS = 2`) apply to inference calls.
- No constructor parameter, setter, or registry accepts a provider/client.

**Proven in P2/P3:** direct import + a Node ESM resolve hook that maps `groq-sdk` to a deterministic fake. The vendor source was never modified. This is harness scaffolding, not an official seam.

**Required adapter:** add `provider` to `AgenticLoop` and `compilePacket` options, or extract a `ProviderPort` with `complete()`/`selectRows()`. A loader shim is acceptable for a spike but not for production.

## 4. Tool execution coupling

- `runTool(name, args, cwd, ctx)` is a module-private function with a hard-coded `switch`:
  - `bash` → `packages/adapter-cli/src/bash-tool.mjs` (OS sandbox) with a legacy `execAsync` fallback; on Windows the sandbox reports `platform-unsupported` and **falls back to unsandboxed exec**.
  - `read_file`, `write_file`, `edit_file`, `delete_file`, `glob`, `grep`, `preview`, image/fetch/web tools.
- Tools call `node:fs`, `node:child_process`, and global `fetch` directly. `ensureInsideCwd` is a lexical `resolve`/`relative` check; it does not `realpath` in `runTool`.
- Permission gate: `permissionShouldFireTool(mode, name, args, ctx)` runs before every non-`task_done` call. `ctx.checkPermission` can deny; it cannot replace implementation.
- `cwd` is a per-call argument; P3a proved the same relative path reads different content in different cwds, and `../outside.txt` is rejected.
- Event sink: `onEvent` is a per-call callback; events are plain JSON (P2).
- Hooks: `PostToolUse` fires after the commitment is written; `PreToolUse` is declared in the catalog but **not fired by the loop**. No hook can provide a tool implementation or a durable pre-side-effect barrier.

**Conclusion:** there is no ToolGateway. P3b proved an experimental gateway by applying a 3-replacement in-memory transform to `lib/agentic.mjs` (export `runTool`, insert gateway dispatch, pass `this.toolGateway` at two call sites). Production reuse requires extracting a `ToolGateway` plus `FileSystem`/`ProcessRunner` ports.

## 5. Canon boundaries

`lib/canon.mjs` (141 lines) is the only storage primitive:

- Append-only JSONL; each row is `row_index`, `ts`, `type`, `payload`, `prev_hash`, `row_hash`; `row_hash = SHA-256(JSON of row fields + prev_hash)`.
- `append()` uses `appendFileSync` only. No `fsync`/`fdatasync`, no lock, no WAL (P8).
- `createCanon(file)` loads **every sibling `*.jsonl` in the same directory** (sorted) before the current file. `verify()` checks only the current file's chain, but reports `rows` as the total size and `last_hash` as the current file's last hash. With an empty current file it reports `rows=N, last_hash=000...` as valid without checking the sibling chain (P7 `sibling_file_merge`).
- `queryByIntent`, `queryByType`, `activeIntent`, `tail`, `size`, `lastHash`.
- Canon row types are informal; `packages/core/src/canon/*` adds commitment, intent DAG, replay, rewind, export, unresolved ledger, provenance, commitment proof.

**Reusable:** `createCanon` and the pure canon modules (`intent.mjs`, `replay.mjs`, `rewind.mjs`, `export.mjs`, `unresolved.mjs`, `provenance.mjs`, `commitment-proof.mjs`, `commit/commitment` pipeline). P5 proved cross-process recovery: a second process reloads the canon, reuses the active intent by exact text, and its compile packet contains the prior user turn and prior witnessed commitment; the chain verifies across processes.

**Not production-grade:** no durability barrier, no independent anchor (a full rewrite with recomputed hashes verifies), no schema versioning, sibling-file merge is implicit and can mix sessions in one scope directory.

## 6. Compile boundaries

`lib/compiler.mjs` (328 lines) exports `compilePacket(canon, userMessage, cwd, groqClient)`:

1. Conversational fast path for greetings only.
2. `selectRelevantRows`: Anthropic Haiku if keys, else Groq JSON selection, else pure-Node fallback. It sends a summary of the last 400 canon rows plus the user message.
3. Deterministic assembler: active intent + selected rows found in `canon.tail(400)` + persistent memory rows (15) + session learnings (15) + current user message.
4. It appends a `session_summary` row when the selector returns one.

`lib/context-builder.mjs` (80 lines) is an alternative O(1) structural builder that is **not imported anywhere** in the tarball. It is a useful extraction candidate.

**Measured (P7):**
- Packet size is flat as history grows: 665 B at 102 rows, 666 B at 1,002, 666 B at 5,002, 667 B at 20,002 (fallback path).
- Assembly is byte-for-byte deterministic for fixed selected row IDs (both calls produced the same SHA-256; the value is run-specific and recorded in `artifacts/tmp/p7-compile/result.json`); a different selector result produces a different packet.
- No budget parameter and no enforcement: a 200 KB user message produced a 205,323-byte packet / 51,331 estimated tokens, despite an 8,192-token test budget.
- Provenance gap: `selectedRows` can contain a row whose type is not rendered (e.g. `compile_result`); the prompt only renders `user_turn` and `witnessed_commitment`. The selected ID is returned to the caller, but not present in the packet text.

## 7. Reusability classification

### Reusable without modification (in principle)

| Module | Why |
|---|---|
| `lib/canon.mjs` | Small, explicit API; P5/P6 evidence. Needs durability/verification hardening, not a rewrite. |
| `packages/core/src/canon/intent.mjs` | Pure functions over canon; deterministic token-overlap DAG. |
| `packages/core/src/canon/commitment.mjs` + `commit/*` | Role-separated propose/witness/append/redress; pure predicates except falsification network. |
| `packages/core/src/canon/replay.mjs`, `rewind.mjs`, `export.mjs` | Read-only projections over canon. |
| `lib/compiler.mjs` assembler | Deterministic given selected IDs; needs a provider/selector port and a budget. |
| `lib/context-builder.mjs` | Pure O(1) builder; currently dead code. |
| `lib/witness/*` (except `falsification.mjs`) | Pure Node checks; `falsification` performs a network lookup. |
| `packages/core/src/memory/hierarchy.mjs` | File-system context walker; injectable root. |
| `packages/core/src/classifier`, `substrate` | Pure regex routing. |
| `lib/permission-modes/*` | Decision logic; module singleton must be threaded. |
| `lib/settings/*` | Parsing/precedence; reads home and process env. |

### Requires adapters

| Module | Adapter |
|---|---|
| `lib/agentic.mjs` `AgenticLoop` | Provider port, ToolGateway, cancellation token, event schema/versioning, injected hook dispatcher, explicit clock/home. Direct import works (P2); tool control requires a patch (P3b). |
| `lib/compiler.mjs` `compilePacket` | Selector port (no SDK construction), budget, provenance for every selected row. |
| `lib/hooks/dispatcher.mjs` | Accept an injected dispatcher instead of `getDefaultDispatcher()`. |
| `lib/inference-router.mjs` | Replace env/home key discovery with a provider registry. |
| `bin/polycode-mcp.mjs` | Add event streaming, permission gate, cancellation; otherwise usable as a thin MCP adapter. |

### Requires extraction or rewrite

| Area | Reason |
|---|---|
| `bin/polycode.mjs` (1,354 lines) | REPL, args, onboarding, key flow, slash commands, session lifecycle, sync; must become an adapter over the runtime. |
| `lib/repl-ui.mjs`, `lib/onboarding.mjs`, `lib/paste-aware-prompt.mjs`, `lib/key-store.mjs`, `lib/slash-commands.mjs`, `lib/deploy.mjs`, `lib/sync.mjs`, `lib/polycode-hosted-client.mjs` | CLI/UI/hosted concerns; not runtime contracts. |
| `runTool` tool switch | Replace with ToolGateway + FileSystem/ProcessRunner/Sandbox ports; current implementations call node APIs directly. |
| Crash-consistency layer | No pre-image, durable `tool.started`, fsync, `tool.outcome_unknown`, reconciliation, or retry guard (P8). This is new code. |
| Canon verification | No independent anchor; verification is local and unauthenticated (P6 limitation). |

## 8. Minimum change surface for the critical behaviors

| Behavior | Minimum surface | Evidence |
|---|---|---|
| Provider injection | Add `provider` option to `AgenticLoop` + `compilePacket`; replace `new Groq`/`new Anthropic`. Spike used a loader shim. | P2, P3a |
| ToolGateway | Export/patch `runTool`; add gateway dispatch; pass gateway at 2 call sites. Spike: 3 replacements. | P3b |
| cwd / event sink | Already per-call (`cwd`, `onEvent`). | P3a, P2 |
| Cancellation | Thread `AbortSignal` through `runTurn`, provider calls, `runTool`, `execAsync`, fetch tools; add a settled/aborted event and a persisted terminal state. None exists today. | P4 |
| Process resume | Already works for canon state; add session identity/terminal-state handling. | P5 |
| Canon verification | Add fsync/durable append, independent anchor, verify all sibling files, report broken row correctly. | P6, P7 |
| Compile budget/provenance | Add budget argument + trim policy; render every selected row or record non-renderable selections explicitly. | P7 |
| Crash consistency | New durable tool lifecycle + reconciliation + compile-packet section. | P8 |

## 9. Evidence index

| Evidence | Path |
|---|---|
| Environment | `spikes/polycode-runtime/artifacts/p1-environment.json` |
| Upstream test attempt | `spikes/polycode-runtime/artifacts/p1-upstream-test.log` |
| P1 result | `spikes/polycode-runtime/artifacts/p1-result.json` |
| P2–P8 results | `spikes/polycode-runtime/artifacts/tmp/*/result.json` |
| Aggregate index | `spikes/polycode-runtime/artifacts/results.json` |
| Static coupling inventory | `spikes/polycode-runtime/artifacts/tmp/static-analysis/static-analysis.json` |
| Harness source | `spikes/polycode-runtime/harness/*.mjs` |
