import { readFileSync } from "node:fs";
import { LIMITATION_OWNERS, UNCOVERED_ROW_OWNERS, ownerForInvariant } from "./owners.js";
import type { ImplementationOwner } from "./types.js";

export type TraceabilityStatus = "covered" | "partial" | "uncovered" | "not-applicable";

export interface TraceabilityRow {
  id: string;
  invariant: string;
  evidence: string;
  status: TraceabilityStatus;
  statusDetail: string;
  owners: ImplementationOwner[];
}

export interface LimitationRow {
  id: string;
  notClaimed: string;
  established: string;
  owners: ImplementationOwner[];
}

function splitRow(line: string): string[] {
  return line
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function parseStatus(cell: string): { status: TraceabilityStatus; detail: string } | null {
  const text = cell.trim();
  if (text.startsWith("covered")) {
    return { status: "covered", detail: text };
  }
  if (text.startsWith("partial")) {
    return { status: "partial", detail: text };
  }
  if (text.startsWith("uncovered")) {
    return { status: "uncovered", detail: text };
  }
  if (text.startsWith("n/a")) {
    return { status: "not-applicable", detail: text };
  }
  return null;
}

function ownersFromCell(cell: string): ImplementationOwner[] {
  const owners = new Set<ImplementationOwner>();
  for (const token of cell.split(/[,/]/).map((value) => value.trim())) {
    if (/^A[1-6]$/.test(token)) owners.add(token as ImplementationOwner);
  }
  return [...owners];
}

/**
 * Parse the frozen traceability matrix. This is a read-only projection of
 * docs/contracts/TRACEABILITY.md; it is never written back.
 */
export function parseTraceability(markdown: string): TraceabilityRow[] {
  const rows: TraceabilityRow[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    if (!line.startsWith("|")) continue;
    const cells = splitRow(line);
    if (cells.length !== 4) continue;
    const id = cells[0] ?? "";
    if (!/^[A-Z][A-Z0-9]*-[0-9A-Za-z]+$/.test(id)) continue;
    const parsed = parseStatus(cells[3] ?? "");
    if (parsed === null) continue;
    rows.push({
      id,
      invariant: cells[1] ?? "",
      evidence: cells[2] ?? "",
      status: parsed.status,
      statusDetail: parsed.detail,
      owners:
        parsed.status === "uncovered"
          ? [...(UNCOVERED_ROW_OWNERS[id] ?? ownerForInvariant(id))]
          : ownerForInvariant(id),
    });
  }
  return rows;
}

/** Parse the accepted-non-claim table from V2_SKELETON_LIMITATIONS.md §2. */
export function parseLimitations(markdown: string): LimitationRow[] {
  const rows: LimitationRow[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    if (!line.startsWith("|")) continue;
    const cells = splitRow(line);
    if (cells.length !== 4) continue;
    const id = cells[0] ?? "";
    if (!/^L\d+$/.test(id)) continue;
    const owners = ownersFromCell(cells[3] ?? "");
    rows.push({
      id,
      notClaimed: cells[1] ?? "",
      established: cells[2] ?? "",
      owners: owners.length > 0 ? owners : [...(LIMITATION_OWNERS[id] ?? ["COORDINATOR"])],
    });
  }
  return rows;
}

export function loadTraceability(root: string): TraceabilityRow[] {
  const file = `${root}/docs/contracts/TRACEABILITY.md`;
  return parseTraceability(readFileSync(file, "utf8"));
}

export function loadLimitations(root: string): LimitationRow[] {
  const file = `${root}/docs/contracts/V2_SKELETON_LIMITATIONS.md`;
  return parseLimitations(readFileSync(file, "utf8"));
}

export interface TraceabilityAssessment {
  row: TraceabilityRow;
  /** Real-implementation evidence only. Baseline fakes never promote a row. */
  realStatus: "verified" | "failed" | "not_verified";
  realEvidence: string[];
  closedBy: string[];
}

/**
 * Assess frozen rows against real-implementation evidence.
 *
 * A `partial` or `uncovered` row is promoted only when a real A6 case that
 * declares `closes: [id]` passed. A `covered` row is verified only when a real
 * scenario carrying that invariant passed. Nothing here consults the baseline.
 */
export function assessTraceability(input: {
  rows: readonly TraceabilityRow[];
  scenarioResults: ReadonlyArray<{
    mode: "baseline" | "real";
    status: string;
    invariants: readonly string[];
    id: string;
  }>;
  closedByCase: ReadonlyMap<string, string[]>;
  failedCases: ReadonlyMap<string, string[]>;
}): TraceabilityAssessment[] {
  const real = input.scenarioResults.filter((result) => result.mode === "real");
  return input.rows.map((row) => {
    const matching = real.filter((result) => result.invariants.includes(row.id));
    const failed = matching.some((result) => result.status === "failed");
    const passed = matching.some((result) => result.status === "passed");
    const realEvidence = matching.map((result) => result.id);
    const closed = input.closedByCase.get(row.id) ?? [];
    const failedForRow = input.failedCases.get(row.id) ?? [];
    let realStatus: TraceabilityAssessment["realStatus"] = "not_verified";
    if (failed || failedForRow.length > 0) {
      realStatus = "failed";
    } else if (row.status === "covered" && passed) {
      realStatus = "verified";
    } else if ((row.status === "partial" || row.status === "uncovered") && closed.length > 0) {
      realStatus = "verified";
    }
    return {
      row,
      realStatus,
      realEvidence: [...realEvidence, ...closed, ...failedForRow],
      closedBy: closed,
    };
  });
}
