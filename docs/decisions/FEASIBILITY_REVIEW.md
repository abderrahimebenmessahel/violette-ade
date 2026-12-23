# Feasibility Review — Polycode Runtime and Theia Shell

**Date:** 2026-12-11  
**Reviewer:** Independent feasibility reviewer  
**Scope:** Review of `spike/polycode-runtime` and `spike/theia-shell` evidence, with independent re-runs of the critical probes. No production code, contracts, or implementation were started. This document is an input to the product decision, **not** the product decision.

**Reviewed inputs**

- `spike/polycode-runtime`: `docs/spikes/polycode/DECISION_MEMO.md`, `docs/spikes/polycode/DEPENDENCY_MAP.md`, `docs/spikes/polycode/SOURCE.json`, harness, artifacts.
- `spike/theia-shell`: `docs/spikes/theia/DECISION_MEMO.md`, `docs/spikes/theia/INTEGRATION_MAP.md`, extension source, evidence.
- `docs/spikes/SPIKE_PROTOCOL.md`.

---

> **Decision-baseline link policy.** Historical absolute worktree links have been rewritten to repository-relative paths or `branch:path` references. Archived source documents are under `docs/decisions/spikes/`; re-run evidence is under `docs/decisions/evidence/`. The original spike reports remain unchanged on their branches. Read this review together with `ERRATA.md`, which records the corrections that govern the decisions.

## 0. Bottom line

| Path | Independent conclusion | Strength |
|---|---|---|
| **Polycode runtime** | **PIVOT is supported.** Do not build the ADE runtime on the published `AgenticLoop`/CLI. Extract or reimplement the Canon/Compile/replay ideas behind explicit ports, cancellation, durability, budget and provenance. The memo's direction is right; several of its strongest phrases are not supported by its own artifacts. | High confidence on the negative findings; medium confidence on reuse cost. |
| **Theia shell** | **Conditional GO for a packaging/integration spike only, not a production commitment.** The browser-target shell, custom widget, RPC, Monaco editor and diff are genuinely demonstrated. Desktop packaging, real transport reconnect, terminal, multi-window routing and real-runtime integration are not. | High confidence on the demonstrated browser shell; low confidence on production packaging and integration. |

The two spikes are **independent halves**. Neither memo proves the other half, and no end-to-end test exists in either branch. A shell that can display a deterministic FakeRuntime does not prove it can host a real agent runtime; a runtime that persists a Canon does not prove it can be cancelled, approved, or packaged inside Theia.

---

## 1. How this review was performed

### 1.1 Re-run method

The original artifacts were copied aside before any re-run. The probes' assertions were not edited. Commands were run from the assigned worktrees:

| Worktree | Commit | State before review |
|---|---|---|
| `the assigned polycode worktree` | `405a727` (`spike/polycode-runtime`) | clean |
| `the assigned Theia worktree` | `a1c22a7` (`spike/theia-shell`) | clean |

Re-run commands:

```bash
# Polycode, from the assigned polycode worktree/spikes/polycode-runtime
node harness/run-all.mjs

# Independent P1 check, from .../vendor/polycode
npm test

# Theia, from the assigned Theia worktree/spikes/theia-shell
npm run test:protocol
npm run build:prod
npm start                                   # background, http://127.0.0.1:3100
node scripts/ui-smoke.mjs
npm ci --dry-run --ignore-scripts           # lockfile consistency only
```

The re-run results were copied into this repository under `docs/decisions/evidence/` before the spike worktrees were restored to their committed state. The spike branches themselves remain unmodified.

### 1.2 Re-run result table

| Probe | Original status | Re-run status | Agreement |
|---|---|---|---|
| P1 Baseline / upstream test | INCONCLUSIVE | INCONCLUSIVE | Yes; independently confirmed `npm test` exits 1 with `MODULE_NOT_FOUND` |
| P2 Headless execution | PASS | PASS | Yes; 7 canon rows, 10 typed events, 3 provider requests |
| P3a Injection surface | PASS | PASS | Yes |
| P3b Tool gateway patch | PASS | PASS | Yes; 1 gateway call, 3 source replacements, vendor SHA unchanged |
| P4 Cancellation | NOT_SUPPORTED | NOT_SUPPORTED | Yes |
| P5 Process restart/resume | PASS | PASS | Yes; but this is state rehydration, not interrupted-run resume |
| P6 Canon verification | PASS | PASS | Yes |
| P7 Compile behavior | PARTIAL | PARTIAL | Yes on status; **exact numbers differ from memo** |
| P8 Crash consistency | INSPECTION_COMPLETE | INSPECTION_COMPLETE | Yes |
| S Static coupling | INVENTORY_COMPLETE | INVENTORY_COMPLETE | Yes |
| Theia protocol tests | 7/7 pass | 7/7 pass | Yes |
| Theia production build | 0 errors | 0 errors (672 ms browser, 306 ms node) | Yes |
| Theia UI smoke | 8/8 pass, `PASS_WITH_WARNINGS` | 8/8 pass, `PASS_WITH_WARNINGS` | Yes; same single favicon 404 |
| Theia `npm ci` | 774 packages in 49 s (log) | Not re-installed; `npm ci --dry-run` reports lockfile up to date | Partial |

**Re-run evidence**

- Polycode index: [results.json](evidence/polycode-rerun/results.json)
- Polycode per-probe results: [probes/](evidence/polycode-rerun/probes/)
- Polycode logs: [logs/](evidence/polycode-rerun/logs/)
- Independent upstream-test attempt: [npm-test.log](evidence/polycode-rerun/npm-test.log)
- Theia protocol: [protocol-tests.log](evidence/theia-rerun/protocol-tests.log)
- Theia build: [build.log](evidence/theia-rerun/build.log)
- Theia UI smoke: [ui-smoke.log](evidence/theia-rerun/ui-smoke.log), [ui-smoke.json](evidence/theia-rerun/ui-smoke.json)
- Theia start: [start.log](evidence/theia-rerun/start.log)
- Theia lockfile check: [npm-ci-dryrun.log](evidence/theia-rerun/npm-ci-dryrun.log)

**Original evidence** (on the spike branches; branch-qualified paths)

- Polycode: `spike/polycode-runtime:spikes/polycode-runtime/artifacts/results.json`, `spike/polycode-runtime:spikes/polycode-runtime/artifacts/`, `spike/polycode-runtime:spikes/polycode-runtime/harness/`
- Theia: `spike/theia-shell:docs/spikes/theia/evidence/`, [INTEGRATION_MAP.md](spikes/theia/INTEGRATION_MAP.md)

---

## 2. Demonstrated facts vs. assumptions and estimates

| Claim | Classification | Basis |
|---|---|---|
| `AgenticLoop` can be imported directly and run headlessly | **Demonstrated** | P2 re-run; direct ESM import; no CLI or TTY |
| Canon survives a real process boundary | **Demonstrated** | P5 spawns two Node processes; second reads prior rows and verifies the chain |
| An interrupted run can be resumed | **Not demonstrated** | P5 starts a new turn; it does not resume an in-flight model/tool call |
| Clean cancellation exists | **Demonstrated negative** | P4: `AbortSignal` ignored; no `cancel`/`abort`; process kill leaves partial Canon |
| Host-controlled tool execution exists without patching | **Demonstrated negative** | P3a: `runTool` private, hard-coded switch; P3b proves a 3-replacement in-memory patch only |
| Final Compile assembly is byte-identical for fixed inputs | **Demonstrated for a fixed selector/canon/cwd** | P7; `session_summary: null`; same SHA-256 |
| Full Compile is deterministic and bounded | **Not demonstrated** | Selector is LLM-dependent; compiler appends `session_summary`; no budget enforcement |
| Canon corruption is detected | **Demonstrated with limits** | P6: payload, prev-hash, deletion, reorder; current file only; no anchor |
| Crash-consistent tool lifecycle exists | **Demonstrated negative** | P8 inspection; P4 dynamic kill |
| Theia can host a custom React task widget via DI | **Demonstrated** | T2; screenshot and UI assertions |
| Theia can stream events over RPC and replay a gap | **Demonstrated at application level** | T3; protocol and UI smoke; not a real socket drop |
| Theia can open Monaco and render a real diff | **Demonstrated** | T4; `DiffUris.encode`; screenshot |
| Theia desktop packaging works | **Not demonstrated** | Browser target only; `@theia/electron` absent; no installer |
| Theia terminal works on Windows | **Not demonstrated** | Not attempted; `node-pty` native risk |
| Theia upgrade cost is “hours to a few days” | **Estimate, unverified** | Memo explicitly says only 1.77.1 was tested |
| Polycode change surface is “Medium” / “Medium–large” | **Estimate** | Based on call-site counts and P3b patch; no production implementation |
| Theia production task console needs “materially more UI code” | **Estimate** | Integration map admits; not measured |
| Theia is a “small, well-contained” extension surface | **Measured for the spike only** | 1,478 lines TS/TSX + 475 lines tests/scripts |

---

## 3. Confirmed evidence

### 3.1 Polycode: direct import works; the CLI is not the runtime boundary

P2 re-run confirms:

- `lib/canon.mjs` and `lib/agentic.mjs` import directly.
- One scripted turn produced 7 Canon rows and 10 typed events with phases `intent`, `ground_complete`, `dispatch`, `act`, `record`.
- No interactive CLI, no TTY parsing, no `readline` in the probe.
- Provider injection is **not** an official seam: `lib/agentic.mjs` constructs `new Groq(...)` inside `runTurn`/`runChatTurn` at `vendor/polycode-reference/lib/agentic.mjs:1277` and `vendor/polycode-reference/lib/agentic.mjs:1612`. P2/P3a use a Node ESM resolve hook to map `groq-sdk` to a fake. Vendor source was not modified.

Evidence: [P2 result](evidence/polycode-rerun/probes/p2-headless.json), [P3a result](evidence/polycode-rerun/probes/p3a.json).

### 3.2 Polycode: cwd/event injection and lexical confinement

P3a re-run confirms:

- `cwd` is a per-call argument; the same relative `README.md` resolves to different content in two different cwds.
- `onEvent` is a per-call callback; events are plain JSON-serializable objects.
- `../outside.txt` is rejected by `ensureInsideCwd`.
- The check is lexical: `resolve`/`relative`, no `realpath` (`vendor/polycode-reference/lib/agentic.mjs:630-640`). A symlink can therefore escape the lexical check; this was not tested.
- There is no `ToolGateway`, tool registry, or tool factory. `runTool` is module-private (`vendor/polycode-reference/lib/agentic.mjs:756`). `ctx.checkPermission` can deny, but cannot supply or replace an implementation.

P3b re-run confirms the experimental adapter:

- A 3-replacement in-memory transform (export `runTool`, insert gateway prologue, pass `this.toolGateway` at two call sites) lets the host implement `read_file`.
- The gateway received one call; the tool result event contained the host string.
- Vendor source SHA-256 before and after is identical; the transform is applied by a Node loader `load` hook, not written to disk.

Evidence: [P3a result](evidence/polycode-rerun/probes/p3a.json), [P3b result](evidence/polycode-rerun/probes/p3b.json).

### 3.3 Polycode: no clean cancellation

P4 re-run confirms the negative result:

- `runTurn` destructures `canon, userMessage, cwd, onEvent, maxIterations, mode, subtype, substrate, permissionMode, permissionSettings, sessionId, hookDir, isSubagent, subagentMaxTurns`; there is **no `signal` parameter** (`vendor/polycode-reference/lib/agentic.mjs:1608`).
- `AgenticLoop` exposes `runChatTurn`, `runIngestTurn`, `runTurn`; no `cancel`/`abort`/`stop`.
- Passing an extra `signal` is silently ignored; the run remains pending after `AbortController.abort()`.
- Killing the process during a model call or a bash call leaves only `session_start`, `user_intent`, `user_turn`, `compile_result`; no `agent_response`, no tool outcome row, no `session_end`.
- On Windows the bash sandbox reports `platform-unsupported` and the loop falls back to unsandboxed `exec`; the P4 stderr records this (`vendor/polycode-reference/lib/agentic.mjs:800-804`).

Evidence: [P4 result](evidence/polycode-rerun/probes/p4.json), [P4 log](evidence/polycode-rerun/logs/p4.log).

### 3.4 Polycode: Canon persistence and verification, with limits

P5 re-run confirms real process separation:

- Two `spawn(process.execPath, ...)` invocations share one Canon file.
- Process A: 8 rows after its turn (`session_start`, `user_intent`, `user_turn`, `compile_result`, two `witnessed_commitment`, `learning`, `session_end`).
- Process B reloads 9 prior rows (including its new `session_start`), reuses the active intent by exact text, and its Compile Packet contains the prior user turn and prior witnessed commitment.
- The chain verifies across processes.
- **Not restored:** process memory, `runTurn`'s local `messages[]`, in-flight model/tool state, provider/client objects, and the prior session id. This is state rehydration, not continuation of an interrupted run.

P6 re-run confirms:

- Valid Canon verifies.
- Payload tamper, `prev_hash` tamper, row deletion, and row reorder are detected.
- CLI `--verify` exits 0 on valid and 1 on corrupt.
- Limitations: `verify()` checks only the current file’s chain (`vendor/polycode-reference/lib/canon.mjs:63-77`); sibling `.jsonl` files are loaded but not verified; malformed JSON lines are skipped; there is no independent anchor/signature.
- With an empty current file, `verify()` reports `rows=N` (total, including siblings) and `last_hash=000...` as valid.

Evidence: [P5 result](evidence/polycode-rerun/probes/p5.json), [P6 result](evidence/polycode-rerun/probes/p6.json).

### 3.5 Polycode: final assembly is deterministic for a fixed selector; full Compile is not

P7 re-run confirms:

- Packet size is flat as synthetic history grows on the fallback path: **658 B at 102 rows, 659 B at 1,002 and 5,002, 660 B at 20,002**.
- With a fixed selector returning rows `[2, 8, 15, 22]`, the same Canon and the same user message, two calls produce the same SHA-256. A different selector produces a different packet.
- Provenance gap: selecting rows `[2, 13]` returns both IDs, but only row `2` is rendered; a `compile_result` row selected by the compiler is silently omitted from packet text.
- Budget: `compilePacket(canon, userMessage, cwd, groqClient)` has no budget/size parameter (`vendor/polycode-reference/lib/compiler.mjs:192`). A 200 KB user message produced **205,316 B / 51,329 estimated tokens** despite a nominal 8,192-token test budget. `estimatedTokens` is computed but never used to trim.
- **Important:** `compilePacket` appends a `session_summary` row when the selector returns one (`vendor/polycode-reference/lib/compiler.mjs:240`). The packet header includes `canon_size` and `canon_last_hash`, so a real selector that returns a summary mutates Canon and changes the next packet. The determinism probe used `session_summary: null`, so it did not exercise this path.

Evidence: [P7 result](evidence/polycode-rerun/probes/p7.json), [P7 log](evidence/polycode-rerun/logs/p7.log).

### 3.6 Polycode: crash-consistency capabilities are absent

P8 re-run and source inspection confirm all six are absent:

1. No pre-image before side effects.
2. No durable `tool.started` row; the only “started” signal is an in-memory event.
3. No `fsync`/`fdatasync`; `canon.append` uses `appendFileSync` only (`vendor/polycode-reference/lib/canon.mjs:89`).
4. No `tool.outcome_unknown`.
5. No persisted retry guard; only an in-memory `toolCallCounts` map that resets on restart.
6. No unresolved-tool section in Compile Packets.

`PreToolUse` is declared in the hook catalog but not fired by the loop; only `PostToolUse` is fired, after the commitment is recorded. A durable pre-side-effect barrier cannot be built on the current hook surface.

Evidence: [P8 result](evidence/polycode-rerun/probes/p8.json).

### 3.7 Polycode: security and provenance findings confirmed

- **Default network egress:** without `GROQ_API_KEY`, the hosted client defaults to `https://polylogicai.com/api/polycode/inference` (`vendor/polycode-reference/lib/polycode-hosted-client.mjs:18`).
- **Witness egress:** `lib/witness/falsification.mjs` calls the Wikipedia API for uncached commitments; the inferred claim text is sent. A cache exists under `~/.polycode/wiki-cache`, but no disable switch was found (`vendor/polycode-reference/lib/witness/falsification.mjs:26`).
- **Optional sync:** `lib/sync.mjs` can send Canon-derived memories to OpenAI embeddings and Supabase; the CLI calls `syncMemories` before `session_end` (`vendor/polycode-reference/lib/sync.mjs:48`, `vendor/polycode-reference/bin/polycode.mjs:1319`).
- **MCP surface:** `bin/polycode-mcp.mjs` calls `AgenticLoop` with `onEvent: () => {}` and a `Promise.race` timeout that returns an error but does not stop the run (`vendor/polycode-reference/bin/polycode-mcp.mjs:224`, `vendor/polycode-reference/bin/polycode-mcp.mjs:397-407`). No permission gate is passed on the MCP `run_agent_turn` path.
- **License:** MIT, `Copyright (c) 2026 Andrew Salvo / Polylogic AI`. The npm tarball is the only source; the canonical GitHub repository returned 404 and the manifest has no `repository` field ([SOURCE.json](spikes/polycode/SOURCE.json)).

### 3.8 Theia: browser shell, widget, RPC, editor and diff are real

Re-run confirms:

- `npm run test:protocol`: **7/7 pass**. Tests cover sequencing, approval/denial, cancellation, task isolation, `afterSeq` gap replay, duplicate suppression, and out-of-order buffering.
- `npm run build:prod`: **0 errors** (browser 672 ms, node 306 ms). The build log says `Could not resolve optional peer dependency '@theia/electron'. Skipping...`, which confirms the browser target.
- `node scripts/ui-smoke.mjs`: **8/8 checks pass**, `PASS_WITH_WARNINGS` due only to the `/favicon.ico` 404.
- Screenshots confirm the Theia workbench, the custom Task Console, the Monaco editor with `greeter.ts`, the side-by-side Monaco diff, streamed messages, an approval card, task switching and cancellation.
- The custom code is ~1,478 lines TS/TSX plus ~475 lines tests/scripts (measured by the integration map; consistent with the file inventory).
- Versions are pinned: Theia 1.77.1, TypeScript 5.9.3, Node 26.13.1; `package-lock.json` is committed; `npm ci --dry-run` reports the lockfile is up to date.

Evidence: [protocol-tests.log](evidence/theia-rerun/protocol-tests.log), [build.log](evidence/theia-rerun/build.log), [ui-smoke.log](evidence/theia-rerun/ui-smoke.log), [ui-smoke.json](evidence/theia-rerun/ui-smoke.json), [start.log](evidence/theia-rerun/start.log).

### 3.9 Theia: packaging, native modules and API surface

- The app is a **browser-target** Theia app. No Electron target, no installer, no signed/notarized build. The memo and integration map correctly mark desktop packaging **INCONCLUSIVE**.
- `drivelist@12.0.2` has no `win32-x64` N-API prebuild and cannot compile without Visual Studio, but `@theia/core` imports it eagerly. The spike uses:
  - `scripts/prepare-native-stub.mjs` to write a fake `drivelist.node` for the bundler, and
  - `scripts/drivelist-shim.js`, which monkey-patches `Module._load` globally to return a stub (`spike/theia-shell:spikes/theia-shell/scripts/drivelist-shim.js:25-26`).
  This is documented and clearly labeled “do not ship,” but it is a global Node loader patch, not merely a local test double.
- `npm ci` blocked four install scripts: `@theia/ffmpeg`, `drivelist`, `keytar`, `puppeteer` (`spike/theia-shell:docs/spikes/theia/evidence/install.log`). The memo’s native list mentions `drivelist`, `keytar`, and later `node-pty`; it does not mention `@theia/ffmpeg`. Packaging scope is therefore larger than the memo’s list.
- Footprint: 774 packages, ~345 MB dev `node_modules`; production frontend `bundle.js` 12,119,396 B raw / 3,219,250 B gzip; `bundle.css` 1,151,998 B gzip.
- Startup on the evidence host: frontend contributions settled in ~4.9 s; `ApplicationShell` warned that the editor and task console “did not accept focus after 2000 ms.” UI smoke still passed; this is a startup/focus quality issue, not a functional failure.
- API surface: the extension uses deep imports from `@theia/core/lib/...` and one explicitly deprecated symbol, `WebSocketConnectionProvider` (`spike/theia-shell:spikes/theia-shell/packages/task-shell/src/browser/task-runtime-client.ts:4`; the `.d.ts` says `@deprecated ... use RemoteConnectionProvider ...`). `DiffUris`, `ApplicationShell.resize`, `RpcConnectionHandler`, and `ReactWidget` are also deep-path imports. There is **no private field access and no monkey-patching of Theia itself**, but these are not a semver-stable public façade.

### 3.10 Theia: reconnect is application-level, not transport-level

The UI proof is honest about its own limits:

- `simulateDisconnect()` sets a client-side flag; live pushes are ignored and counted as dropped.
- `reconnect()` calls `subscribe(taskId, afterSeq)` and replays the gap. The UI measured 3 dropped, 3 replayed, 0 duplicates, messages 1 → 3.
- No websocket was killed; no backend was restarted. `onDidOpenConnection` is wired but was not exercised by a real transport drop. The backend event log is in-memory; a backend restart loses it.

This is correctly marked **INCONCLUSIVE** in the memo and integration map. It is a real gap for a desktop app, not a proven behavior.

---

## 4. Discrepancies

### D1. P7 exact numbers do not match the memo or its own artifact

The memo says “665 B at 102 rows → 667 B at 20,002 rows” and “205,323 B / 51,331-token packet.” The committed artifact and the re-run both say:

| Metric | Memo | Artifact / re-run |
|---|---:|---:|
| Packet at 102 rows | 665 B | **658 B** |
| Packet at 1,002 rows | 666 B | **659 B** |
| Packet at 5,002 rows | 666 B | **659 B** |
| Packet at 20,002 rows | 667 B | **660 B** |
| Oversized packet | 205,323 B / 51,331 tokens | **205,316 B / 51,329 tokens** |

The offset is consistently 7 bytes, which suggests the memo was drafted from an earlier run with a different `cwd` path length (the packet embeds `working_directory`). The qualitative conclusion — flat size as history grows — is correct, but the memo’s exact numbers are not reproducible from the committed artifact and should not be quoted as measurements.

### D2. “Bounded” packets is not supported

The recommendation says the runtime “produces bounded, byte-deterministic packets for fixed selections.” P7 proves two different things:

- **Flat vs. history** on the fallback path (small synthetic packets).
- **Deterministic assembly** for a fixed selector, fixed Canon, fixed cwd and fixed user message.

It does **not** prove a token/byte bound. There is no budget parameter and no enforcement; a 200 KB user message produced a 205 KB packet. “Bounded” is contradicted by the memo’s own P7 failure. The accurate statement is “small and flat for the tested fallback, but unbounded for user input and not budget-enforced.”

### D3. P5 is state rehydration, not interrupted-run resume

The memo labels P5 “Restart/resume — PASS” and says “Process B reloaded the 8 prior rows ... reused the active intent ... saw the prior user turn and prior witnessed commitment.” That is accurate. But P5 does **not** resume an interrupted model call, tool call, or turn. Process B starts a new turn and appends new rows; the prior session id is not restored. The memo does disclose “live process memory, in-flight tool/model state and provider objects are not restored,” but the headline “resume” is broader than the evidence. For a desktop ADE, “resume” normally means continuing interrupted work, which is exactly the untested case.

### D4. P1 is not a self-contained test

`harness/p1-baseline.mjs` does not run `npm test`. It reads a pre-existing `artifacts/p1-upstream-test.log` and hard-codes `exit_code: 1`. The log’s path references a **different worktree** (`C:\Users\user\.zcode\worktrees\8319\Violette ADE\...`), not the reviewed worktree. I independently ran `npm test` in the reviewed vendor tree and confirmed the same `MODULE_NOT_FOUND` result, so the conclusion stands. But P1 is a recorded observation, not a reproducible probe; a future re-run must execute the command rather than read a stale log.

### D5. “Deterministic full Compile” is not established

The memo’s detailed sections are mostly careful: the selector is LLM-dependent and the determinism claim is about final assembly. The problem is the headline wording and the test design:

- The determinism probe uses a **fixed selector** returning fixed IDs and `session_summary: null`.
- The real `compilePacket` appends `session_summary` to Canon when the selector returns one (`vendor/polycode-reference/lib/compiler.mjs:240`).
- The packet header includes `canon_size` and `canon_last_hash`, so the append changes the next packet even with the same selector.
- The packet also includes persistent memory, session learnings, active intent, cwd, and the unbounded user message.

Therefore: **assembly is deterministic given fixed Canon + selector output + cwd + message; full Compile is not deterministic and not bounded.** The memo should state the precondition explicitly everywhere, not just in the P7 note.

### D6. Theia “no private API hacks” is stronger than the evidence

The integration map correctly says deep imports are Theia’s normal convention but not a semver-stable public façade, and it discloses the deprecated `WebSocketConnectionProvider`. The decision memo’s §1 and §4 say “no private API hacks” / “public mechanisms.” Literal reading: no private fields, no monkey-patching of Theia, no generated-file edits. True. Practical reading: the extension depends on deep `@theia/core/lib/...` paths and one deprecated class. That is an unstable API surface, not a private-API violation. The wording should be “no private internals; several deep imports and one deprecated symbol,” not “no private API hacks.”

Separately, the `drivelist` workaround monkey-patches Node’s `Module._load` globally. The memo says “no monkey-patching of Theia,” which is literally true, but the shim is a non-trivial environment patch. It is disclosed in §2/§7 and the README; it must not be mistaken for production readiness.

### D7. Theia reconnect table can be misread as a transport proof

The memo’s T3 row says “3 events dropped while offline, 3 replayed, 0 duplicate renders.” That is a real application-level measurement. But “dropped while offline” means the **client ignored live pushes**, not that a websocket dropped. The memo marks real transport reconnect **INCONCLUSIVE** in §2, and the integration map is explicit. The table is accurate only if read with that caveat; a reader skimming §1 could over-credit it.

### D8. Theia native/packaging list is incomplete

The install log shows four blocked install scripts: `@theia/ffmpeg`, `drivelist`, `keytar`, `puppeteer`. The memo’s packaging gate lists `drivelist`, `keytar`, and later `node-pty`; it omits `@theia/ffmpeg`. `puppeteer` is a CLI/dev dependency, but `@theia/ffmpeg` is part of the Theia CLI/application-manager graph and may matter for packaging. The gate should enumerate the full native/optional matrix, not a subset.

### D9. Theia multi-window routing is not addressed

`FakeRuntimeServer` stores a **single** `client` proxy and `setClient` overwrites it on every connection (`spike/theia-shell:spikes/theia-shell/packages/task-shell/src/node/fake-runtime-server.ts:37`). The generated app includes a secondary window, but the spike tests one browser page. With two windows, only the last-connected window would receive pushes. This is a concrete design limitation for a desktop ADE and is not mentioned in either Theia memo. It may be fixable with a per-connection client registry or an event bus, but it is untested.

### D10. “T6 Build evidence” is browser build evidence

The memo’s T6 row says “Clean production build passes; full UI smoke passes 8/8 against the production bundle. Desktop/Electron packaging is INCONCLUSIVE.” This is internally consistent, but the row label “Build evidence” and the headline “THEIA GO” can be read as packaging readiness. The gate in §4 is the correct reading; the table should say “browser production build” explicitly.

Minor discrepancies, not material:

- Memo says ~343 MB dev `node_modules`; measured ~345 MB (rounding).
- Memo line counts differ by one from `wc -l` (trailing-newline convention).
- P1 environment records `npm: null` while npm 12.2.2 was used.

---

## 5. Missing evidence

### 5.1 Polycode runtime

1. **Upstream test suite and repository.** P1 is INCONCLUSIVE. The tarball omits `test/`; the Git repository is 404; no issue tracker. There is no regression net for the vendor code.
2. **Graceful cancellation.** No API; `AbortSignal` ignored; process kill is the only stop. No evidence for cancelling a pending provider request or a running tool without killing the process.
3. **Crash-consistent tool lifecycle.** No pre-image, durable `tool.started`, `fsync`, `tool.outcome_unknown`, reconciliation, or persisted retry guard.
4. **Resume after interruption.** P5 only rehydrates a completed history into a new turn. No test recovers from the partial Canon state P4 leaves behind.
5. **Compile budget and provenance.** No budget enforcement; selected non-renderable rows are omitted; no unresolved-tool section.
6. **Compile determinism with `session_summary`.** The summary append path is untested for idempotence/determinism.
7. **Canon verification completeness.** Sibling files are not verified; no independent anchor; malformed/truncated tail behavior is not tested; concurrent writers are not tested.
8. **Permission and approval integration.** `ctx.checkPermission` can deny, but there is no blocking approval request/resume flow. P2/P3a/P3b run with `bypassPermissions`; permission enforcement is not exercised.
9. **Windows sandbox and path confinement.** Windows bash is unsandboxed; `ensureInsideCwd` is lexical and does not `realpath`; symlink escape is untested.
10. **Network egress controls.** Hosted proxy default, Wikipedia witness calls, and Supabase/OpenAI sync have no demonstrated disable/consent flow.
11. **MCP as a runtime surface.** No event stream (`onEvent: () => {}`), no permission gate, no cancellation; the timeout does not stop the run.
12. **Scale/concurrency.** No multi-session, multi-workspace, concurrent-writer, or long-running memory/performance evidence.
13. **Supply chain/license.** No dependency vulnerability review, no package provenance beyond the npm tarball, no trademark review.

### 5.2 Theia shell

1. **Electron packaging and installer.** No Electron target, `theia package`, signed installer, notarization, auto-update, or packaged smoke.
2. **Native module matrix.** `drivelist`, `keytar`, `@theia/ffmpeg`, and later `node-pty` on Windows/Electron ABI; no prebuilt binaries or build-tools pipeline.
3. **Real transport reconnect.** No forced websocket drop, no backend restart, no durable event log. The current event log is in-memory.
4. **Terminal.** Not attempted; `@theia/terminal` + `@theia/process` + `node-pty` unproven.
5. **Real runtime integration.** No Polycode or clean-runtime integration: event mapping, cancellation, approval, tool execution, permissions, session persistence, workspace selection.
6. **Multi-window/multi-client routing.** Single client proxy; secondary window not tested.
7. **Theia AI orchestrator.** Explicitly out of scope. If the product needs Theia AI, its DI/packaging/API surface is unmeasured.
8. **Upgrade cycle.** Only 1.77.1 tested; deep-import churn and the deprecated `WebSocketConnectionProvider` migration are not measured across a release.
9. **Production UI scope.** Composer, markdown rendering, transcript virtualization, keybindings/focus, accessibility, multi-run persistence are not built or estimated in code.
10. **Security.** Localhost RPC authentication/CSP/workspace trust, webview isolation, file-access policy, and extension supply chain are not reviewed.
11. **Performance.** Startup ~4.9 s and focus warnings on the evidence host; memory/CPU and bundle size on target hardware are not measured.
12. **Licensing.** Theia is `EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0`; distribution obligations for a modified/embedded Theia are not reviewed in the memo.

### 5.3 Cross-spike

- No end-to-end test of Theia frontend + real runtime backend.
- No shared event schema/contract between `RuntimeEvent` (Theia) and Polycode’s typed `onEvent` events.
- No decision on process model (in-process vs child process vs MCP) for the runtime inside Theia.
- No proof that Theia’s cancellation/approval UI can be backed by the runtime; Polycode has neither a cancellation API nor a blocking approval API.

---

## 6. Independent recommendation — Polycode path

**Recommendation: PIVOT, with stronger conditions than the memo states.**

The memo’s core judgment is correct: the reusable value is in Canon, Compile, intent/witness/replay, not in the published `AgenticLoop`/CLI. P2, P5, P6 and P7 support that. P3b shows a gateway is mechanically possible but requires patching; P4 and P8 show the runtime is not safe for an agent that mutates files and runs commands.

I would proceed as follows (input to the decision, not implementation):

1. **Do not adopt `AgenticLoop` or `bin/polycode.mjs` as the production runtime.** Treat them as reference implementations.
2. **Extract or reimplement** the small, proven pieces: append-only hash-chained Canon, the deterministic packet assembler, intent/replay/rewind, and the pure witness checks. The Canon and compiler are small enough (≈140 and ≈327 lines) that a clean implementation with tests may be cheaper and safer than vendoring an untested tarball.
3. **Build the missing runtime contracts as first-class requirements, not patches:** `ProviderPort`, `ToolGateway`, `FileSystem`/`ProcessRunner`/`Sandbox`, cancellation token threaded through provider/tool/exec/fetch, explicit clock/home/cwd, event schema, permission/approval policy.
4. **Add durability before any file/command mutation:** `fsync` or a journal, durable `tool.started`, `outcome_unknown`, startup reconciliation, and a persisted idempotency key for non-idempotent tools.
5. **Add Compile budget and provenance:** a budget argument with a trim policy; render every selected row or explicitly mark non-renderable selections; inject unresolved tool outcomes.
6. **Harden verification:** verify all sibling files, add an independent anchor/signature, handle malformed/truncated tails, and report the current file’s rows/hash honestly.
7. **Make egress explicit and off by default:** no hosted proxy fallback, no Wikipedia witness calls, no Supabase/OpenAI sync without consent and a visible setting.
8. **Build a regression suite for the extracted modules.** Since the upstream suite is unavailable, the extraction is only as safe as the tests written around it. P2–P8 are a good start, but they are probes, not a product test suite.
9. **Keep the MIT license and copyright notice.** Do not use the Polycode name or visual identity; trademark rights are not granted.

**What would change this to GO:** upstream repository and test suite available and passing at the pinned commit; cancellation proven without process kill; an officially supported ToolGateway; crash consistency at least through durable `tool.started` + `outcome_unknown` + reconciliation; Compile budget/provenance and Canon verification with an anchor.

**What would change this to STOP:** inability to establish source provenance or license clarity, or evidence that the extracted code cannot be maintained without the vendor. The MIT tarball is sufficient for reference, but not for an unowned production dependency.

**What I would not do:** call the current P5 result “resume,” call the current Compile “bounded,” or treat P3b’s loader patch as a production seam.

---

## 7. Independent recommendation — shell path

**Recommendation: CONDITIONAL GO for a packaging and integration spike only. Do not treat “THEIA GO” as a production commitment yet.**

The shell evidence is real: Theia gives Monaco, diff, layout, file system, preferences, theming and a DI/RPC extension model for ~1.5k lines of custom code. The browser-target build and UI smoke reproduce. That is a credible reason to keep Theia as the leading shell candidate and **not** start a hand-built shell now.

But the hardest parts are exactly the ones not tested. I would gate production commitment on all of the following:

1. **Electron packaging on Windows.** Create the Electron target, run `theia package`, produce a signed installer, launch the packaged app, and repeat T2–T5 against it. Resolve the full native matrix (`drivelist`, `keytar`, `@theia/ffmpeg`, later `node-pty`) for the Electron ABI. Remove the `drivelist` shim from the shipped build.
2. **Real transport resilience.** Force a websocket drop and a backend restart; prove `onDidOpenConnection` resync with a real gap; decide whether the event log must be durable.
3. **Terminal.** Prove `@theia/terminal` + `@theia/process` + `node-pty` on Windows, including packaged-app native loading.
4. **Real runtime integration.** Wire a real runtime (the PIVOT runtime, not FakeRuntime) through the RPC boundary: event streaming, cancellation, approval/permission, tool execution, workspace/session identity, and persistence. Prove that the Theia cancel and approval controls actually stop/continue real work.
5. **Multi-window/multi-client routing.** Replace the single `client` proxy with a per-connection registry or event bus; test two windows and a reconnect.
6. **One upgrade cycle.** Upgrade across one Theia release, migrate off deprecated `WebSocketConnectionProvider`, and measure deep-import churn. The “hours to a few days” estimate is unverified.
7. **Production UI scope.** Build/estimate the composer, markdown, transcript virtualization, keybindings/focus, accessibility and multi-run persistence. The 1,478-line spike is not the production UI.
8. **Security and licensing.** Review localhost RPC auth/CSP, workspace trust, webview isolation, extension supply chain, and EPL-2.0/GPL-2.0-with-Classpath obligations.

**Cost posture to carry into planning:** 774 packages and ~345 MB dev tree; 12.1 MB raw / 3.2 MB gzip frontend JS plus 1.15 MB gzip CSS; ~4.9 s frontend contribution settling on the evidence host; monthly Theia releases; at least four install scripts blocked by npm’s default policy. These are normal for an IDE shell but material for an ADE installer.

**What would justify a SHELL PIVOT:** failure to produce a signed/installable Windows build within the gate budget because of native-module or Theia packaging limits; a required upgrade breaking the used extension/RPC APIs more than once per cycle; or a task-centric UX that requires replacing layout/editor/diff rather than extending them. None of those is proven today. Do not start an alternative shell pre-emptively.

**What would not justify a pivot:** the browser shell’s favicon 404, the current DI warning, or the absence of Theia AI in this spike. Those are cosmetic or out of scope, not shell limitations.

---

## 8. What the combined evidence does and does not support

**Supported:** a Theia browser shell can display a task console and Monaco diff; a Polycode-like Canon can persist across processes and detect tampering; final packet assembly can be deterministic; a host can inject cwd/events; a tool gateway is mechanically reachable with a small patch.

**Not supported:** an installable desktop ADE; a real runtime behind the Theia UI; cancellation of a real run; approval pause/resume of a real run; crash-consistent file/command execution; a token-bounded Compile; resume after interruption; multi-window event routing; a maintenance/upgrade cost that is known rather than estimated.

The responsible next step is **not** to choose a final product architecture from these two memos. It is to run a narrow integration/packaging spike against the PIVOT runtime boundary and the Electron build, with the gates above. Until then, the memos are useful evidence, not a product decision.

---

## Appendix A — Re-run evidence index

| Evidence | Path |
|---|---|
| Polycode re-run index | [results.json](evidence/polycode-rerun/results.json) |
| Polycode re-run logs | [logs/](evidence/polycode-rerun/logs/) |
| Polycode re-run probe results | [probes/](evidence/polycode-rerun/probes/) |
| Independent upstream test | [npm-test.log](evidence/polycode-rerun/npm-test.log) |
| Theia protocol re-run | [protocol-tests.log](evidence/theia-rerun/protocol-tests.log) |
| Theia build re-run | [build.log](evidence/theia-rerun/build.log) |
| Theia UI smoke re-run | [ui-smoke.log](evidence/theia-rerun/ui-smoke.log), [ui-smoke.json](evidence/theia-rerun/ui-smoke.json) |
| Theia start re-run | [start.log](evidence/theia-rerun/start.log) |
| Theia lockfile check | [npm-ci-dryrun.log](evidence/theia-rerun/npm-ci-dryrun.log) |

## Appendix B — Original evidence roots

- Polycode branch `spike/polycode-runtime`, worktree `the assigned polycode worktree`:
  - [DECISION_MEMO.md](spikes/polycode/DECISION_MEMO.md)
  - [DEPENDENCY_MAP.md](spikes/polycode/DEPENDENCY_MAP.md)
  - [SOURCE.json](spikes/polycode/SOURCE.json)
  - `spike/polycode-runtime:spikes/polycode-runtime/artifacts/results.json`
  - `spike/polycode-runtime:spikes/polycode-runtime/harness/`
- Theia branch `spike/theia-shell`, worktree `the assigned Theia worktree`:
  - [DECISION_MEMO.md](spikes/theia/DECISION_MEMO.md)
  - [INTEGRATION_MAP.md](spikes/theia/INTEGRATION_MAP.md)
  - [evidence/](spikes/theia/evidence/)
  - `spike/theia-shell:spikes/theia-shell/packages/task-shell/`

## Appendix C — Review limitations

- I did not re-install `node_modules`; I verified the committed `npm ci` log, the installed tree, and lockfile consistency via `npm ci --dry-run`. A full clean install remains a packaging-gate item.
- I did not run Electron packaging, terminal, or real-runtime integration; those are missing evidence by design.
- P4’s process-kill behavior is Windows-specific in this environment; macOS/Linux sandbox behavior may differ, but the missing cancellation API is platform-independent.
- P7’s packet sizes are path-dependent because the packet embeds `working_directory`; exact byte counts should be quoted with the artifact, not from the memo.
- The Theia UI screenshots were inspected visually; the functional assertions come from `ui-smoke.json` / `ui-smoke.log`.
