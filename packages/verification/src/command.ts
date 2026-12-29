/**
 * Command-tool (contract 2.1.0) verification gates and checklist.
 *
 * The frozen 2.0.0 traceability matrix (docs/contracts/TRACEABILITY.md,
 * 153 rows) is never modified; the 2.1.0 command-tool items (ADR-0006 §6.2
 * CMD-V01..CMD-V16) are tracked here and in the verification manifest. The
 * existing suite count gates (71/30/46 and conformance-2.1 = 22) remain
 * unchanged; this module adds separate command case gates only.
 */

export const COMMAND_CONTRACT_VERSION = "2.1.0" as const;
export const CONFORMANCE_2_1_EXPECTED_TESTS = 22;

export const COMMAND_INTEGRATION_CASE_IDS = [
  "INT-CMD-01",
  "INT-CMD-02",
  "INT-CMD-03",
  "INT-CMD-04",
  "INT-CMD-05",
  "INT-CMD-06",
  "INT-CMD-07",
  "INT-CMD-08",
  "INT-CMD-09",
  "INT-CMD-10",
  "INT-CMD-11",
  "INT-CMD-12",
  "INT-CMD-13",
  "INT-CMD-14",
  "INT-CMD-15",
  "INT-CMD-16",
  "INT-CMD-17",
  "INT-CMD-18",
] as const;

export const COMMAND_E2E_CASE_IDS = [
  "E2E-CMD-01",
  "E2E-CMD-02",
  "E2E-CMD-03",
  "E2E-CMD-04",
  "E2E-CMD-05",
  "E2E-CMD-06",
] as const;

export interface CommandCaseGateInput {
  /** Omit when the integration layer was not selected; the group is then not required. */
  integrationCaseIds?: readonly string[];
  /** Omit when the E2E layer was not selected; the group is then not required. */
  e2eCaseIds?: readonly string[];
}

export interface CommandCaseGateResult {
  ok: boolean;
  expectedIntegration: number;
  expectedE2e: number;
  observedIntegration: number;
  observedE2e: number;
  missingIntegration: string[];
  missingE2e: string[];
  problems: string[];
}

/** Verifies the command case IDs were actually loaded; a missing case fails the gate. */
export function evaluateCommandCaseGate(input: CommandCaseGateInput): CommandCaseGateResult {
  const integration = input.integrationCaseIds === undefined ? null : new Set(input.integrationCaseIds);
  const e2e = input.e2eCaseIds === undefined ? null : new Set(input.e2eCaseIds);
  const missingIntegration =
    integration === null
      ? []
      : COMMAND_INTEGRATION_CASE_IDS.filter((id) => !integration.has(id));
  const missingE2e =
    e2e === null ? [] : COMMAND_E2E_CASE_IDS.filter((id) => !e2e.has(id));
  const problems: string[] = [];
  if (missingIntegration.length > 0) {
    problems.push(`missing command integration case(s): ${missingIntegration.join(", ")}`);
  }
  if (missingE2e.length > 0) {
    problems.push(`missing command E2E case(s): ${missingE2e.join(", ")}`);
  }
  const duplicateIntegration =
    input.integrationCaseIds === undefined ? [] : findDuplicates(input.integrationCaseIds);
  const duplicateE2e = input.e2eCaseIds === undefined ? [] : findDuplicates(input.e2eCaseIds);
  if (duplicateIntegration.length > 0) {
    problems.push(`duplicate integration case id(s): ${duplicateIntegration.join(", ")}`);
  }
  if (duplicateE2e.length > 0) {
    problems.push(`duplicate E2E case id(s): ${duplicateE2e.join(", ")}`);
  }
  return {
    ok: problems.length === 0,
    expectedIntegration: integration === null ? 0 : COMMAND_INTEGRATION_CASE_IDS.length,
    expectedE2e: e2e === null ? 0 : COMMAND_E2E_CASE_IDS.length,
    observedIntegration:
      integration === null
        ? 0
        : COMMAND_INTEGRATION_CASE_IDS.length - missingIntegration.length,
    observedE2e: e2e === null ? 0 : COMMAND_E2E_CASE_IDS.length - missingE2e.length,
    missingIntegration,
    missingE2e,
    problems,
  };
}

export interface CommandChecklistItem {
  /** ADR-0006 §6.2 plan id. */
  id: string;
  title: string;
  /** Integration / E2E case ids and conformance-2.1 test labels providing evidence. */
  evidence: readonly string[];
}

export const COMMAND_CHECKLIST: readonly CommandChecklistItem[] = [
  {
    id: "CMD-V01",
    title: "Happy path: command stdout/stderr exit 0; approve/execute; projection; no raw in Canon",
    evidence: ["INT-CMD-01", "INT-CMD-02", "INT-CMD-18", "E2E-CMD-01", "conformance-2.1:CMD-V01"],
  },
  {
    id: "CMD-V02",
    title: "Deny command: tool.denied, no tool.started, no spawn",
    evidence: ["INT-CMD-03", "conformance-2.1:CMD-V02"],
  },
  {
    id: "CMD-V03",
    title: "Timeout with kill grace: COMMAND_TIMEOUT, tree reaped, run continues",
    evidence: ["INT-CMD-04", "E2E-CMD-03", "conformance-2.1:CMD-V03"],
  },
  {
    id: "CMD-V04",
    title: "Cancel mid-command: cancel_requested -> terminal -> receipt -> run.cancelled, no post-terminal events",
    evidence: [
      "INT-CMD-05",
      "INT-CMD-06",
      "INT-CMD-07",
      "E2E-CMD-04",
      "conformance-2.1:CMD-V04",
    ],
  },
  {
    id: "CMD-V05",
    title: "Process-tree kill and injected kill failure -> outcome_unknown(kill_failed)",
    evidence: [
      "INT-CMD-04",
      "INT-CMD-05",
      "INT-CMD-08",
      "conformance-2.1:CMD-V05",
    ],
  },
  {
    id: "CMD-V06",
    title: "Crash after tool.started recovers as crash_after_started, blocks, user-only reconcile",
    evidence: ["INT-CMD-09", "E2E-CMD-05", "conformance-2.1:CMD-V06"],
  },
  {
    id: "CMD-V07",
    title: "Crash before terminal event: unknown outcome, no hash inference, no re-run",
    evidence: ["INT-CMD-09", "conformance-2.1:CMD-V07"],
  },
  {
    id: "CMD-V08",
    title: "Output caps: 1 MiB blobs, 2 KiB progress frames, 64 KiB stream, 4 KiB projection, task-local blobs",
    evidence: ["INT-CMD-10", "INT-CMD-16", "conformance-2.1:CMD-V08"],
  },
  {
    id: "CMD-V09",
    title: "Redaction: raw blobs exact; progress/projection/UI redacted; Canon metadata-only; binary safe",
    evidence: ["INT-CMD-11", "E2E-CMD-02", "conformance-2.1:CMD-V09"],
  },
  {
    id: "CMD-V10",
    title: "Env isolation: child sees only the exact Windows/POSIX allowlist",
    evidence: ["INT-CMD-12", "conformance-2.1:CMD-V10"],
  },
  {
    id: "CMD-V11",
    title: "Provider batch: commands serialize with separate approvals; denial blocks later calls",
    evidence: ["INT-CMD-18", "conformance-2.1:CMD-V11"],
  },
  {
    id: "CMD-V12",
    title: "cwd/task confinement: preflight rejection, own worktree cwd, absolute path non-claim",
    evidence: ["INT-CMD-13", "INT-CMD-17", "conformance-2.1:CMD-V12"],
  },
  {
    id: "CMD-V13",
    title: "Packaged Windows E2E: approval card, transcript, progress, timeout, cancel, outcome_unknown+reconcile",
    evidence: [
      "E2E-CMD-01",
      "E2E-CMD-02",
      "E2E-CMD-03",
      "E2E-CMD-04",
      "E2E-CMD-05",
      "E2E-CMD-06",
      "conformance-2.1:CMD-V13",
    ],
  },
  {
    id: "CMD-V14",
    title: "Compatibility: 2.0.0 runs command-free, initialize negotiation, 2.1.0 boundary, normal package",
    evidence: [
      "INT-CMD-14",
      "INT-CMD-15",
      "E2E-CMD-06",
      "conformance-2.1:CMD-V14",
    ],
  },
  {
    id: "CMD-V15",
    title: "Retry/binding: new approval required, oracle not invoked, non-zero exit continuation",
    evidence: ["INT-CMD-02", "INT-CMD-03", "conformance-2.1:CMD-V15"],
  },
  {
    id: "CMD-V16",
    title: "Race/edge matrix: preflight, timeout race, duplicate cancel, frames/version, schema probes",
    evidence: [
      "INT-CMD-06",
      "INT-CMD-07",
      "INT-CMD-10",
      "INT-CMD-13",
      "INT-CMD-14",
      "INT-CMD-15",
      "INT-CMD-16",
      "conformance-2.1:CMD-V16",
    ],
  },
];

export interface CommandChecklistAssessmentItem {
  id: string;
  title: string;
  evidence: string[];
  status: "covered" | "missing-case" | "missing-unit" | "deferred";
  missing: string[];
}

export interface CommandChecklistResult {
  ok: boolean;
  contractVersion: string;
  conforms: {
    frozenCountGates: { main: number; adversarial: number; scenarios: number };
    conformance2_1ExpectedTests: number;
  };
  items: CommandChecklistAssessmentItem[];
  problems: string[];
}

const UNIT_EVIDENCE = new Set(
  [
    "CMD-V01",
    "CMD-V02",
    "CMD-V03",
    "CMD-V04",
    "CMD-V05",
    "CMD-V06",
    "CMD-V07",
    "CMD-V08",
    "CMD-V09",
    "CMD-V10",
    "CMD-V11",
    "CMD-V12",
    "CMD-V13",
    "CMD-V14",
    "CMD-V15",
    "CMD-V16",
  ].map((id) => `conformance-2.1:${id}`),
);

/**
 * Resolve every 2.1.0 checklist item against the loaded real/E2E case ids.
 * Missing case ids in a selected layer, or an unmapped conformance-2.1 test,
 * make the checklist fail. A layer that was not selected is reported as
 * deferred rather than missing.
 */
export function evaluateCommandChecklist(input: {
  integrationCaseIds?: readonly string[];
  e2eCaseIds?: readonly string[];
}): CommandChecklistResult {
  const integrationLoaded = input.integrationCaseIds !== undefined;
  const e2eLoaded = input.e2eCaseIds !== undefined;
  const available = new Set<string>([
    ...(input.integrationCaseIds ?? []),
    ...(input.e2eCaseIds ?? []),
  ]);
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const item of COMMAND_CHECKLIST) {
    if (ids.has(item.id)) problems.push(`duplicate checklist item ${item.id}`);
    ids.add(item.id);
  }
  const expectedIds = Array.from({ length: 16 }, (_, index) => `CMD-V${String(index + 1).padStart(2, "0")}`);
  for (const id of expectedIds) {
    if (!ids.has(id)) problems.push(`checklist is missing ${id}`);
  }
  const items: CommandChecklistAssessmentItem[] = COMMAND_CHECKLIST.map((item) => {
    const missing: string[] = [];
    let deferred = false;
    let missingUnit = false;
    for (const entry of item.evidence) {
      if (entry.startsWith("conformance-2.1:")) {
        if (!UNIT_EVIDENCE.has(entry)) {
          missing.push(entry);
          missingUnit = true;
        }
        continue;
      }
      if ((COMMAND_INTEGRATION_CASE_IDS as readonly string[]).includes(entry)) {
        if (!integrationLoaded) {
          deferred = true;
          continue;
        }
        if (!available.has(entry)) missing.push(entry);
        continue;
      }
      if ((COMMAND_E2E_CASE_IDS as readonly string[]).includes(entry)) {
        if (!e2eLoaded) {
          deferred = true;
          continue;
        }
        if (!available.has(entry)) missing.push(entry);
        continue;
      }
      // Unknown case id reference (typo or removed case without checklist update).
      missing.push(entry);
    }
    const status: CommandChecklistAssessmentItem["status"] =
      missing.length === 0
        ? deferred
          ? "deferred"
          : "covered"
        : missingUnit
          ? "missing-unit"
          : "missing-case";
    if (missing.length > 0) {
      problems.push(`${item.id} has unresolved evidence: ${missing.join(", ")}`);
    }
    return {
      id: item.id,
      title: item.title,
      evidence: [...item.evidence],
      status,
      missing,
    };
  });
  // Every command integration/E2E case must be referenced by at least one
  // checkpoint item, so a new case cannot silently drop out of the checklist.
  const referenced = new Set<string>();
  for (const item of COMMAND_CHECKLIST) {
    for (const entry of item.evidence) {
      if (!entry.startsWith("conformance-2.1:")) referenced.add(entry);
    }
  }
  for (const caseId of COMMAND_INTEGRATION_CASE_IDS) {
    if (!referenced.has(caseId)) problems.push(`case ${caseId} is not referenced by any CMD-V item`);
  }
  for (const caseId of COMMAND_E2E_CASE_IDS) {
    if (!referenced.has(caseId)) problems.push(`case ${caseId} is not referenced by any CMD-V item`);
  }
  return {
    ok: problems.length === 0,
    contractVersion: COMMAND_CONTRACT_VERSION,
    conforms: {
      frozenCountGates: { main: 71, adversarial: 30, scenarios: 46 },
      conformance2_1ExpectedTests: CONFORMANCE_2_1_EXPECTED_TESTS,
    },
    items,
    problems,
  };
}

function findDuplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return [...duplicates];
}
