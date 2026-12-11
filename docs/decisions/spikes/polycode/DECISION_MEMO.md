# Polycode Feasibility — Decision Memo

**Date:** 2026-12-11
**Source:** `@polylogicai/polycode@2.0.0-rc.0` npm tarball, SHA-512 `6amPCqmqf5ENugVyScP9QMTg4fpcWbZ86UIbR8uP/zG65eaIHqLRKkc4kXMa2pYSHrLXJhMUL82eMhfBcriTvA==`, gitHead `1c62e5d61ee970ba5197693a4dba1497fd4d6d20`, MIT. The canonical GitHub repository (`polylogicai/polycode`) returned 404 / "Repository not found" on 2026-12-11; the npm manifest has no `repository` field. See `SOURCE.json`.

## Recommendation: **PIVOT**

Reuse Polycode's Canon, Compile and witness algorithms. Do **not** build the ADE runtime on the published `AgenticLoop`/CLI as-is. Build a small, explicit runtime around extracted components.

This is not STOP: the source is MIT, imports directly (P2), persists and resumes across processes (P5), verifies Canon corruption (P6), and produces bounded, byte-deterministic packets for fixed selections (P7). It is not GO: the two critical runtime controls that a desktop ADE depends on — cancellation and host-controlled tool execution — are absent or require source patches (P3b, P4), the upstream test suite is not published (P1), and crash consistency is entirely unimplemented (P8).

## Evidence summary

| Probe | Status | Result |
|---|---|---|
| P1 Baseline | **INCONCLUSIVE** | Dependencies install; `npm test` fails `MODULE_NOT_FOUND` because `test/run-all.mjs` is excluded from the published tarball. No upstream baseline exists. |
| P2 Headless execution | **PASS** | `AgenticLoop` and `createCanon` import directly; one deterministic FakeProvider turn produced 7 canon rows, typed JSON events (`intent`, `ground_complete`, `dispatch`, `act/tool_call`, `act/tool_result`, `record`), and a valid chain. No CLI, no TTY parsing. |
| P3 External tool injection | **PARTIAL** | cwd and `onEvent` are per-call injectable (P3a PASS); filesystem is confined lexically; there is **no ToolGateway** and `runTool` is private. P3b proved a 3-replacement in-memory patch is enough to inject a host tool implementation. |
| P4 Cancellation | **NOT SUPPORTED** | Passing an `AbortSignal` is ignored; `runTurn` has no `signal` parameter and `AgenticLoop` has no cancel/abort method. Killing the process during a model call or a bash call leaves only `session_start/user_intent/user_turn/compile_result`; no `agent_response`, no tool row, no `session_end`. |
| P5 Restart/resume | **PASS** | Two separate Node processes shared one Canon. Process B reloaded the 8 prior rows (9 including its new `session_start`), reused the active intent by exact text, saw the prior user turn and prior witnessed commitment in its Compile Packet, and verified the chain across processes. Live process memory, in-flight tool/model state and provider objects are not restored. |
| P6 Canon verification | **PASS (with limits)** | Valid Canon verifies; payload tamper, `prev_hash` tamper, row deletion and row reorder are all detected; CLI `--verify` exits 0/1 correctly. Limitations: only the current file chain is checked, malformed JSON is skipped, and there is no independent anchor (a full rewrite with recomputed hashes would verify). |
| P7 Compile behavior | **PARTIAL** | Packet size is flat: 665 B at 102 rows → 667 B at 20,002 rows (fallback path). Final assembly is byte-identical for fixed selected row IDs (same SHA-256 on both calls; value is run-specific and recorded in `result.json`). No budget enforcement: a 200 KB user message produced a 205,323 B / 51,331-token packet despite an 8,192-token budget. Provenance gap: selected rows of non-rendered types are omitted from packet text. |
| P8 Crash consistency | **INSPECTION COMPLETE** | All six capabilities are absent: no pre-image, no durable `tool.started`, no fsync, no `tool.outcome_unknown`, no persisted retry guard, no unresolved-outcome section in Compile Packets. `runTool` and `canon.append` are the two localized extension points. |

Artifacts: `spikes/polycode-runtime/artifacts/results.json`, `artifacts/tmp/*/result.json`, `artifacts/logs/*.log`.

## Failed and inconclusive tests

- **P1 is INCONCLUSIVE, not a pass.** The tarball's `files` list omits `test/`; the declared command cannot run. Any future GO decision must first obtain the upstream repository or test suite.
- **P4 is a negative result.** Clean cancellation was not proven because no cancellation API exists. `AbortSignal` in the options object is silently ignored; process termination is the only stop mechanism and it leaves partial Canon state.
- **P7 budget enforcement failed.** `compilePacket(canon, userMessage, cwd, groqClient)` has no budget/size parameter. `estimatedTokens` is computed but never used to trim. The observed 205 KB packet is a concrete violation.
- **P3 tool injection is partial.** cwd, events and provider work; host-controlled tool implementation requires a source patch or loader transform. The published loop has no seam.
- **P6/P7 verification limits.** `verify()` only checks the current file; sibling `.jsonl` files are merged for reads but never verified. With an empty current file, `--verify` reports `rows=N, last_hash=000...` and exits 0 without checking prior sessions.

## Required change surface

| Area | Change | Size |
|---|---|---|
| Runtime boundary | Extract `AgenticLoop` from CLI concerns; add explicit `RuntimeOptions` (provider, cwd, fs, process runner, event sink, clock, cancellation token, permission policy, home). | Medium |
| Provider | Add a `ProviderPort`; remove `new Groq` / `new Anthropic` from library code. | Small (3 call sites) |
| Tools | Extract `runTool` into a `ToolGateway`; add `FileSystem`/`ProcessRunner`/`Sandbox` ports. P3b shows a 3-replacement feasibility patch. | Medium–large |
| Cancellation | Thread `AbortSignal` through `runTurn`, provider calls, `runTool`, `execAsync` and fetch tools; emit and persist an aborted terminal state. | Medium (≈10 call sites) |
| Durability | `fsync` in `canon.append`; pre-image + durable `tool.started`; `tool.outcome_unknown`; startup reconciliation; no automatic retry of non-idempotent tools. | Medium–large (new code) |
| Compile | Budget argument + trim policy; render or explicitly mark every selected row; inject unresolved tool outcomes. | Small–medium |
| Verification | Verify all sibling files; add an independent anchor/signature; fix misleading `rows`/`last_hash` reporting. | Medium |
| CLI | Demote `bin/polycode.mjs` (1,354 lines) to an adapter; keep the MCP entry as a thin surface with events/permissions/cancellation. | Medium |

## Security and maintenance risks

1. **Default network egress.** With no `GROQ_API_KEY`, the CLI uses the hosted proxy `https://polylogicai.com/api/polycode/inference`. The MCP server does the same. A desktop ADE must make provider selection explicit and local-first.
2. **Witness data leak.** `lib/witness/falsification.mjs` calls the Wikipedia API on every uncached commitment with the claim text (task summaries and tool claims). There is no disable switch. This is an unadvertised egress channel and a privacy review item.
3. **Optional sync.** `lib/sync.mjs` can send Canon-derived memories to Supabase/OpenAI embeddings, and the CLI can sync Canon to a VM at session exit, when environment variables are configured. Fail-open by design.
4. **Windows sandbox gap.** `packages/adapter-cli/src/bash-tool.mjs` reports `platform-unsupported` on Windows and the loop falls back to unsandboxed `exec` (observed in P4). This is unacceptable for an ADE that runs agent-generated shell commands on a user desktop.
5. **Path confinement is lexical.** `ensureInsideCwd` in `runTool` uses `resolve`/`relative`, not `realpath`. The settings permission grammar does realpath, but the MCP `run_agent_turn` path passes no `checkPermission`; only the OS bash sandbox remains on macOS/Linux, and nothing on Windows.
6. **Verification is unauthenticated.** The SHA-256 chain detects accidental edits only. An attacker who can write the Canon can rewrite every row and hash; there is no signature or external anchor.
7. **No crash consistency.** A crash after a non-idempotent side effect loses the invocation; on restart the model may retry it. There is no pre-image, durable started row, fsync, outcome-unknown state, or reconciliation.
8. **No context budget.** User messages and selected content are unbounded; a malicious or accidental large prompt can exhaust the model window or the host budget.
9. **Source provenance.** No public Git history, issue tracker, or upstream tests. The npm tarball is the only evidence. Version `2.0.0-rc.0` is a release candidate; APIs are unstable.
10. **License.** MIT permits reuse and modification with notice. It does not grant trademark rights; the product name and visual identity must be new. Preserve `LICENSE` and the copyright notice.

## Rationale, linked to evidence

- **Why not STOP:** the license is clear (MIT), the tarball verifies against the registry (`SOURCE.json`), code imports directly (P2), Canon survives process restart (P5), and corruption is detected (P6). There is a real, reusable core.
- **Why not GO:** GO requires the critical headless/runtime/resume behaviors to be proven and the remaining changes localized. Cancellation is not merely missing an option — the run cannot be stopped without killing the process (P4). Tool execution cannot be host-controlled without patching the vendor (P3b). The upstream suite is unavailable (P1), so there is no regression safety net. Crash consistency is entirely absent (P8), which is disqualifying for an agent that mutates files and runs commands.
- **Why PIVOT:** the valuable, proven parts are Canon, Compile, intent, witness and replay (P5–P7). The CLI and `AgenticLoop` are the wrong integration boundary: a 2,457-line loop with a hard-coded tool switch, internal provider construction, a global hook/permission mode, and no cancellation. The correct plan is to extract the proven algorithms and build a small runtime with explicit ports, then reuse the CLI only as an adapter.

## What would change the recommendation to GO

1. Upstream Git history and the test suite become available, and `npm test` passes at the pinned commit.
2. Cancellation is implemented and proven to stop a model request and a running tool without process termination.
3. A ToolGateway is accepted upstream (or an adapter is officially supported) without patching vendor source.
4. Crash consistency is implemented at least through durable `tool.started` + `outcome_unknown` + reconciliation.
5. Compile Packet budget and provenance are enforced, and Canon verification covers all files with an anchor.

Until then, the responsible decision is **PIVOT**: keep Canon/Compile, build the runtime cleanly, and do not treat Polycode's CLI loop as the production engine.
