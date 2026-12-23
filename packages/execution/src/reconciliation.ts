import type {
  ReconciliationEvidence,
  ToolReconciledPayload,
} from "@violette/contracts";
import type { FileMutator } from "./mutator.ts";

/** The minimum durable facts a crashed mutation leaves behind. */
export interface RecoverableMutation {
  toolCallId: string;
  targetPath: string;
  baseContentHash: string | null;
  plannedPostContentHash: string | null;
  preImageRef: string | null;
  tempFileName: string | null;
}

export interface ReconciliationDecision {
  mode: "hash_evidence";
  resolution: "applied" | "not_applied";
  decidedBy: "runtime";
  decisionId: null;
}

/**
 * Collects the evidence a reconciliation decision needs without touching the
 * mutation.
 *
 * The target is read through the evidence path resolver, which tolerates a
 * target that the tool policy would now reject (swapped link, hard link). The
 * observed hash is `null` when the target cannot be read, including when it is
 * missing; the classifier then refuses to guess.
 */
export async function collectReconciliationEvidence(
  mutator: FileMutator,
  mutation: RecoverableMutation,
): Promise<ReconciliationEvidence> {
  const observedContentHash = await mutator.hashExisting(mutation.targetPath);
  const tempPresent =
    mutation.tempFileName === null
      ? false
      : await mutator.tempPresent(mutation.targetPath, mutation.toolCallId);
  return {
    targetPath: mutation.targetPath,
    baseContentHash: mutation.baseContentHash,
    plannedPostContentHash: mutation.plannedPostContentHash,
    observedContentHash,
    tempPresent,
    preImageRef: mutation.preImageRef,
  };
}

/**
 * Decides whether hash evidence is decisive (REC-2/REC-3).
 *
 * - observed equals the planned post hash → `applied`
 * - observed equals the base hash → `not_applied`
 * - anything else, including a missing/unreadable file → `ambiguous`
 *
 * Applied is checked first. If base and post happen to be identical, the
 * mutation is provably visible, so `applied` is the honest answer.
 */
export function classifyHashEvidence(
  evidence: ReconciliationEvidence,
): "applied" | "not_applied" | "ambiguous" {
  const observed = evidence.observedContentHash;
  if (observed === null) return "ambiguous";
  if (evidence.plannedPostContentHash !== null && observed === evidence.plannedPostContentHash) {
    return "applied";
  }
  if (evidence.baseContentHash !== null && observed === evidence.baseContentHash) {
    return "not_applied";
  }
  return "ambiguous";
}

/** Returns the durable decision payload for decisive hash evidence, else null. */
export function hashEvidenceDecision(
  evidence: ReconciliationEvidence,
): ReconciliationDecision | null {
  const resolution = classifyHashEvidence(evidence);
  if (resolution === "ambiguous") return null;
  return {
    mode: "hash_evidence",
    resolution,
    decidedBy: "runtime",
    decisionId: null,
  };
}

/** Builds the frozen payload for a runtime-decided reconciliation. */
export function hashEvidenceReconciledPayload(
  toolCallId: string,
  evidence: ReconciliationEvidence,
): ToolReconciledPayload | null {
  const decision = hashEvidenceDecision(evidence);
  if (decision === null) return null;
  return {
    toolCallId,
    mode: decision.mode,
    resolution: decision.resolution,
    evidence,
    decidedBy: decision.decidedBy,
    decisionId: decision.decisionId,
  };
}

/**
 * Post-decision cleanup when the runtime knows the exact tool call. A
 * `not_applied` mutation may leave its temp file; a reconciled tool is terminal
 * and the mutation is never re-executed (REC-5). `applied` performs no cleanup:
 * the rename already consumed the temp file and the target is authoritative.
 */
export async function cleanupTempForNotApplied(
  mutator: FileMutator,
  targetPath: string,
  toolCallId: string,
  resolution: "applied" | "not_applied",
): Promise<void> {
  if (resolution === "not_applied") {
    await mutator.cleanupTemp(targetPath, toolCallId);
  }
}
