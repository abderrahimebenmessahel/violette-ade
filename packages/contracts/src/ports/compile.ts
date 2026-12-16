import type { EventType } from "../events.ts";
import type { CanonSnapshot } from "./canon.ts";

export interface CompileBudget {
  /** Hard limit in UTF-8 bytes. The only normative budget (CMP-13). */
  maxPromptBytes: number;
  /**
   * Advisory token cap: recorded in provenance, never enforced. `null` when
   * the caller has no estimate. A host needing exact tokens must supply a
   * different metric (CONTRACTS §17).
   */
  maxEstimatedTokens: number | null;
}

export interface SelectionInput {
  /**
   * `provided` = caller/selector supplied a fixed list.
   * `scripted` = deterministic test selector.
   * `model` = an LLM selected rows; the compiler must not claim deterministic
   * selection for this mode.
   */
  mode: "provided" | "scripted" | "model";
  /** Ordered by relevance. Duplicates and missing rows are handled explicitly. */
  rowIndices: readonly number[];
  /** Summary supplied by the caller. Compile NEVER appends it to Canon. */
  sessionSummary: string | null;
  /** Hash of the selector output, for provenance. */
  selectionHash: string | null;
}

export interface UnresolvedSideEffect {
  toolCallId: string;
  /** The eventId of the `tool.outcome_unknown` row in the snapshot. */
  unknownEventId: string;
  targetPath: string;
  baseContentHash: string | null;
  plannedPostContentHash: string | null;
}

export interface CompileRequest {
  /**
   * Explicit identity supplied by the caller. The pure compiler never
   * generates an id (CMP-1). The runtime preparation component may generate
   * one before calling Compile.
   */
  compileId: string;
  projectId: string;
  taskId: string;
  runId: string;
  /** Immutable, verified read-only snapshot. Compile performs no Canon writes. */
  canon: CanonSnapshot;
  userMessage: string;
  budget: CompileBudget;
  selection: SelectionInput;
  /**
   * Every task-scoped unresolved mutating outcome must be supplied and is
   * rendered mandatorily (RUN-14, REC-11).
   */
  unresolvedSideEffects: readonly UnresolvedSideEffect[];
}

export type SectionName =
  | "header"
  | "unresolved_side_effects"
  | "session_summary"
  | "active_intent"
  | "selected_rows"
  | "user_message"
  | "footer";

export interface SectionBytes {
  section: SectionName;
  bytes: number;
}

export interface RenderedRowProvenance {
  rowIndex: number;
  seq: number;
  type: EventType;
  bytes: number;
}

export type OmissionReason =
  | "budget"
  | "unsupported_type"
  | "missing_from_snapshot"
  | "duplicate_selection";

export interface OmittedRowProvenance {
  rowIndex: number;
  reason: OmissionReason;
}

export interface CompileProvenance {
  contractVersion: string;
  compileId: string;
  canonBranchId: string;
  canonRowCount: number;
  canonLastRowHash: string;
  canonSnapshotDigest: string;
  selectionMode: SelectionInput["mode"];
  selectionHash: string | null;
  sectionBytes: readonly SectionBytes[];
  renderedRows: readonly RenderedRowProvenance[];
  omittedRows: readonly OmittedRowProvenance[];
  /** Selected rows that are never trimmable (active intent, unresolved). */
  mandatoryRowIndices: readonly number[];
  unresolvedToolCallIds: readonly string[];
  budget: CompileBudget;
  promptBytes: number;
  estimatedTokens: number;
  /** True only for the final assembly step given this exact request. */
  deterministicAssembly: true;
  /** Always false: selection itself is outside the deterministic claim. */
  selectionDeterministic: false;
}

export interface CompileResult {
  prompt: string;
  promptBytes: number;
  estimatedTokens: number;
  resultHash: string;
  provenance: CompileProvenance;
}

/**
 * Compile port.
 *
 * Contract obligations:
 * - Pure and read-only: no Canon append, no filesystem read, no provider call,
 *   no clock, no randomness. All inputs arrive in `request`, including an
 *   explicit `compileId` and an attested snapshot.
 * - Byte-deterministic for a fixed request: same rows + same assembly inputs
 *   produce the same prompt bytes.
 * - The selected-section header is charged to the budget; when one more row
 *   would exceed the budget the compiler trims instead of failing (CMP-3).
 * - Every selected row is either rendered or listed in
 *   `provenance.omittedRows` with a reason.
 * - User input is never truncated. If mandatory content exceeds budget, throw
 *   COMPILE_BUDGET_EXCEEDED.
 * - Unresolved side effects are mandatory and never trimmed.
 * - A snapshot whose `snapshotDigest` does not match its rows, or that is not
 *   verified, must be rejected (CMP-7/CMP-12).
 * - Token estimates are advisory and never cause rejection (CMP-13).
 */
export interface CompilePort {
  compile(request: CompileRequest): CompileResult;
}
