/**
 * Failure routing from frozen invariant ids to implementation owners.
 *
 * The freeze record (CONTRACTS_FREEZE_V2.md §7) is authoritative:
 *   A1 runtime core, per-run state, admission, task-scoped unresolved outcomes
 *   A2 Canon framing/lease/repair, pure Compile
 *   A3 sidecar host, JSON-RPC transport, process lifecycle
 *   A4 execution, file mutation ordering, crash/restart recovery, fsync
 *   A5 Theia backend wiring, sidecar ownership, UI
 *   A6 end-to-end verification, backpressure over the pipe, performance
 *
 * The provider/agent loop is not named separately in §7; it is routed to A4
 * (execution path) with a note, because A4 owns the model-driven execution path
 * in the implementation guide. The coordinator may override this table.
 */
import type { ImplementationOwner } from "./types.js";

const PREFIX_OWNERS: ReadonlyArray<{ prefix: string; owners: ImplementationOwner[] }> = [
  { prefix: "CMD", owners: ["A1"] },
  { prefix: "RUN", owners: ["A1"] },
  // Legacy CAN-* finding tags in the frozen scenarios are cancellation races.
  { prefix: "CAN", owners: ["A1"] },
  { prefix: "CANON", owners: ["A2"] },
  { prefix: "CMP", owners: ["A2"] },
  { prefix: "ENV", owners: ["A2"] },
  { prefix: "RPC", owners: ["A3"] },
  { prefix: "TRANS", owners: ["A3"] },
  { prefix: "TOOL", owners: ["A4"] },
  { prefix: "TEX", owners: ["A4"] },
  { prefix: "FS", owners: ["A4"] },
  { prefix: "READ", owners: ["A4"] },
  { prefix: "REC", owners: ["A4"] },
  { prefix: "PROV", owners: ["A4"] },
  { prefix: "AGENT", owners: ["A4"] },
  { prefix: "SEC", owners: ["A6"] },
];

const EXACT_OWNERS: Readonly<Record<string, ImplementationOwner[]>> = {
  // Run-state recovery is A1's; execution/fsync recovery is A4's.
  "REC-6": ["A1", "A4"],
  "REC-10": ["A1", "A4"],
  "REC-12": ["A1"],
  "REC-13": ["A1"],
  "REC-14": ["A1"],
  "REC-15": ["A1"],
  // A6 closes the fencing test; the implementation owner stays A2.
  "CANON-1c": ["A2"],
  // RPC backpressure over the pipe is an A6-owned closure of an A3 behavior.
  "RPC-7": ["A3", "A6"],
  // Path/hard-link defenses.
  "SEC-3": ["A4"],
  "SEC-5": ["A4"],
  "SEC-7": ["A4"],
  "SEC-8": ["A4"],
};

/** Frozen-uncovered rows and the owner who must supply missing evidence. */
export const UNCOVERED_ROW_OWNERS: Readonly<Record<string, ImplementationOwner[]>> = {
  "TOOL-11": ["A1"],
  "FS-9": ["A4"],
  "TRANS-12": ["A3"],
  "CANON-13": ["A2"],
  "AGENT-6": ["A4"],
  "SEC-9": ["A6"],
};

/** Accepted skeleton non-claims (V2_SKELETON_LIMITATIONS.md §2). */
export const LIMITATION_OWNERS: Readonly<Record<string, ImplementationOwner[]>> = {
  L1: ["A2"],
  L2: ["A2", "A6"],
  L3: ["A3", "A6"],
  L4: ["A6"],
  L5: ["A3"],
  L6: ["A6"],
};

export function ownerForInvariant(invariant: string): ImplementationOwner[] {
  if (EXACT_OWNERS[invariant] !== undefined) return [...EXACT_OWNERS[invariant]];
  for (const entry of PREFIX_OWNERS) {
    if (invariant.startsWith(`${entry.prefix}-`)) return [...entry.owners];
  }
  return ["COORDINATOR"];
}

export function ownersForInvariants(invariants: readonly string[]): ImplementationOwner[] {
  const seen = new Set<ImplementationOwner>();
  for (const invariant of invariants) {
    // Review finding ids (F1, F10) are not contract invariants.
    if (/^F\d+$/.test(invariant)) continue;
    if (invariant.startsWith("L") && /^L\d+$/.test(invariant)) {
      for (const owner of LIMITATION_OWNERS[invariant] ?? ["COORDINATOR"]) seen.add(owner);
      continue;
    }
    for (const owner of ownerForInvariant(invariant)) seen.add(owner);
  }
  if (seen.size === 0) seen.add("COORDINATOR");
  return [...seen];
}

export function mergeOwners(
  ...groups: ReadonlyArray<readonly ImplementationOwner[] | undefined>
): ImplementationOwner[] {
  const seen = new Set<ImplementationOwner>();
  for (const group of groups) {
    for (const owner of group ?? []) seen.add(owner);
  }
  return [...seen];
}
