# Contract Freeze Record — Version 2.1.0

- **Contract version:** `2.1.0` (additive command tool)
- **Status:** **Frozen** at `2.1.0`
- **RPC protocol:** `2.0` (unchanged)
- **Canon format:** `2.0.0` (unchanged)
- **Normative document:** [CONTRACTS_2_1_0.md](CONTRACTS_2_1_0.md)
- **Date:** 2026-12-24

## Sources

- **Design branch:** `docs/agent-command-v2.1` at `958caaf` (accepted design
  record: ADR-0006, CONTRACT_2_1_0_PROPOSAL, COMMAND_TOOL_INTERFACE,
  COMMAND_OPEN_QUESTIONS, COMMAND_DESIGN_REMEDIATION, acceptance reports).
- **Re-acceptance branch:** `review/command-v2.1-acceptance-2` at `3c1dbea`
  (`COMMAND_DESIGN_ACCEPTANCE_2.md`, verdict `FREEZE_2_1_0_READY`, 0 findings).
- **Freeze branch:** `contract/2.1.0-freeze` from public `main` (`e236c86`,
  Violette ADE 0.4.1), with:
  - `51b7396` merge of `docs/agent-command-v2.1`;
  - `a1809c7` merge of `review/command-v2.1-acceptance-2`.
- **Freeze commit:** the commit carrying this record and the contract pack
  changes.

## Schema sets and digests

Unless noted, schema-set digests are SHA-256 over ascending filename order,
`<filename>\0<sha256(file bytes)>\n`, with LF-committed bytes. Manifest
digests are SHA-256 of the exact `index.json` bytes.

### Frozen 2.1.0 schema set (new): `packages/contracts/schemas/v2.1/**`

- Files: `common.schema.json`, `command.schema.json`, `event.schema.json`,
  `errors.schema.json`, `ports.schema.json`, `index.json` (6 files, copied
  verbatim from the accepted design copies at
  `docs/contracts/proposals/v2.1/**`).
- **Schema-set digest:**
  `ce8fc942216637fb904a301eea74f666ad11109c3cc47db506f334e0b3b667f4`
- **Manifest digest (`index.json`):**
  `7f60ce746325c103089d2d9acece69d467f7dde64663b9ab388921658730a1c9`
- Manifest metadata: `contractVersion: "2.1.0"`, `rpcProtocolVersion: "2.0"`,
  `canonVersion: "2.0.0"`, 4 tool names, 3 mutating tool names, 31 event
  types, 7 command types.

### Frozen 2.0.0 schema set (unchanged): `packages/contracts/schemas/v2/**`

- Byte-identical to the renamed 2.0.0 freeze (see
  [RENAME_ERRATUM.md](../decisions/RENAME_ERRATUM.md)).
- **Manifest digest (`index.json`):**
  `a8da6464905883e7da69a9578433f416b80d7d63c1567a792dffec47cfa8cf5c`
  (unchanged).
- **Schema-set digest:**
  `fa0f003371ab79deb60bedd73d8084a1c50fe6b78e86a4c1656d7e6fe1c39a3d`
  (unchanged from the renamed 2.0.0 freeze).

### Contract 2.1.0 TypeScript surface

`packages/contracts/src/` adds the accepted 2.1.0 surface while keeping the
legacy 2.0.0 constants/catalog unchanged:

- version constants and `ContractVersion`/`isSupportedContractVersion`;
  `schema-dispatch.ts` helpers select `schemas/v2` vs `schemas/v2.1` by
  envelope `schemaVersion`;
- `ToolName` includes `command`; legacy `TOOL_NAMES`/`MUTATING_TOOL_NAMES`/
  `TOOL_DEFINITIONS`/`isToolName` remain the three-tool 2.0.0 surface;
  versioned catalog/helpers (`TOOL_NAMES_2_1_0`, `MUTATING_TOOL_NAMES_2_1_0`,
  `TOOL_DEFINITIONS_2_1_0`, `toolDefinitionsForRun`, `isToolNameForVersion`,
  `isMutatingTool`, `requiresBaseContentHash`) are added;
- command constants/argument types, `normalizeCommandCwd`, command result
  shapes (`CommandStreamSummary`, `CommandResultSummary`,
  `CommandProgressPayload`) and optional `command` fields on
  `ToolFinishedPayload`/`ToolFailedPayload`/`ToolExecuteResult`; `kill_failed`
  and `process_exit_observed`; new error codes `COMMAND_TIMEOUT`,
  `COMMAND_CANCELLED`, `COMMAND_SPAWN_FAILED`;
- 2.1.0 stream-frame progress payload extensions;
- host-only additive types: `ToolScope.contractVersion` (optional in the
  shared type to keep legacy 2.0.0 host call sites compiling; 2.1.0 hosts
  supply it), `ToolExecuteInput.signal`, `ToolBeginInput`, `ToolBeginStarted`,
  `ToolBeginRejected`, `ToolBeginResult`, `CommandProgressSink`,
  `CommandProgressChunk`, `ToolRunOutcome`, `ToolTerminalEvent`.
- Versioned proposal aliases (`ProposalCore2_1_0`, `StoredProposal2_1_0`,
  `ToolArguments2_1_0`) admit normalized command arguments while the default
  `ProposalCore`/`StoredProposal` keep the legacy argument shape for frozen
  sources.

**ToolName deviation:** none. The widened `ToolName` (`read|write|edit|command`)
compiles and passes with the byte-identical frozen `packages/conformance/**`
and `packages/conformance-adversarial/**` sources; the legacy `isToolName`
predicate and legacy catalogs remain 2.0.0-only. (The only additive typing
tolerance is optional `ToolScope.contractVersion` noted above.)

## Compile format

`packages/compile/src/compiler.ts` uses a compile-format-local
`COMPILE_PACKET_VERSION = "2.0.0"` constant instead of the global
`CONTRACT_VERSION`; emitted packet header (`[violette compile-packet v2.0.0]`),
provenance `contractVersion: "2.0.0"`, and compile tests remain unchanged and
byte-identical.

## Verification and wire-neutrality baseline

- **New suite ownership:** `packages/conformance-2.1/` owns the contract 2.1.0
  suite (22 tests: CMD-V01..CMD-V16, contract surface, strict Ajv compile of
  v2+v2.1 schemas, 54 accepted boundary assertions). Verification manifest
  entry `CONFORMANCE-2_1` has its own count gate; the frozen 2.0.0 gates remain
  unchanged (71 main tests, 30 adversarial tests, 46 scenarios).
- **Frozen 2.0.0 suites:** `packages/conformance/**` and
  `packages/conformance-adversarial/**` are byte-identical and pass unchanged.
- **Wire-neutrality scope:** `packages/contracts`, `packages/conformance`,
  `packages/conformance-adversarial`, `packages/conformance-2.1`,
  `docs/contracts`. The baseline hashes canonical LF bytes and records **120**
  frozen files. The freeze record itself (`docs/contracts/CONTRACTS_FREEZE_V2_1.md`)
  is excluded because it records the baseline digest; it is evidence metadata,
  not a frozen wire artifact.
- **Old baseline digest** (2.0.0, 96 files, LF-normalized):
  `ebc301ab719f4f0ee3d9ef9bb56806fdd84ce0baac09c34f11549d1237154dac`
- **New baseline digest** (2.1.0, 120 files, canonical LF):
  `f9ff6394ca62605611c33d914e2b50d0f47b7628183250d9f0e228e6def7e3cf`
- **New baseline:** `tests/fixtures/wire-neutrality-baseline.json`, internal
  `schemaVersion: 1`, `frozenPaths` above.

## Accepted non-claims

The 2.1.0 contract keeps the accepted ADR-0006 non-claims: no sandbox /
container / OS-level filesystem or network restriction or privilege drop; no
prevention of absolute paths, `cd`, symlink traversal, or writes outside the
task worktree by the command itself; no prevention of reading user
credentials/keychains/browser data available to the OS user; no complete secret
detection in command output or command text; no CPU/memory/disk/fork quotas; no
encryption at rest for proposal/output blobs or automatic blob retention/GC; no
interactive commands, TTY/PTY, stdin, or long-lived background services; no
transactional command outcomes or rollback; no automatic retry, automatic
reconciliation, or hash-based command reconciliation; no exact reproduction of
provider context after restart; no power-loss durability beyond blob-store
fsync; no cross-platform process-tree kill for a child deliberately escaping
its job/process group; no mixed-version (2.0.0 + 2.1.0) subscriptions on one
task branch (the app negotiates 2.1.0; a 2.0.0 session stays on 2.0.0 runs and
sees only 2.0.0 rows; a 2.1.0 row on a 2.0.0 session is out of contract and the
shell fails closed through its unsupported-version path with no typed protocol
error or reinitialize promise); no user-facing terminal or general Automation
API shell.

Open questions: [COMMAND_OPEN_QUESTIONS.md](COMMAND_OPEN_QUESTIONS.md) records
no blocking questions; only deferred non-blocking future items remain.
