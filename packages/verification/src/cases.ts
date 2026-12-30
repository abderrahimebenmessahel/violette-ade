import { mkdir, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { ConformanceTarget } from "@violette/conformance";
import { firstLine, truncate } from "./conformance.js";
import { makeEntry } from "./manifest.js";
import { mergeOwners, ownersForInvariants } from "./owners.js";
import {
  CaseNotApplicable,
  CaseNotRun,
  type CaseContext,
  type ImplementationOwner,
  type SkeletonComposition,
  type VerificationCase,
  type VerificationEntry,
} from "./types.js";

export interface CaseRunResult {
  entries: VerificationEntry[];
  /** Real-mode PASSES that close a frozen partial/uncovered row. */
  closedByCase: Map<string, string[]>;
  /** Real-mode FAILS, routed to the invariant ids the case exercises. */
  failedCases: Map<string, string[]>;
}

export interface RunCasesInput {
  cases: readonly VerificationCase[];
  mode: "baseline" | "real";
  composition: SkeletonComposition;
  /** Already-created/validated target; the runner creates one when absent. */
  target?: ConformanceTarget;
  workspaceRoot: string;
  artifactsDir: string;
  /** Case ids to run; empty/undefined runs all. */
  only?: readonly string[] | undefined;
  reporter?: "json" | "human";
  keepTemp?: boolean;
  /** Wall-clock bound per case. A hung target is a FAIL, not an eternal CI job. */
  caseTimeoutMs?: number;
}

export async function runCases(input: RunCasesInput): Promise<CaseRunResult> {
  const entries: VerificationEntry[] = [];
  const closedByCase = new Map<string, string[]>();
  const failedCases = new Map<string, string[]>();
  const only = input.only !== undefined && input.only.length > 0 ? new Set(input.only) : null;

  const target =
    input.target ??
    (await input.composition.createTarget({ workspaceRoot: input.workspaceRoot }));
  for (const testCase of input.cases) {
    if (only !== null && !only.has(testCase.id)) continue;
    const started = Date.now();
    const entry = await runOne(testCase, {
      ...input,
      target,
    });
    entry.durationMs = Date.now() - started;
    entries.push(entry);
    if (input.reporter === "human") {
      const suffix =
        entry.status === "PASS" || entry.status === "NOT_APPLICABLE"
          ? ""
          : ` — ${entry.reason ?? entry.detail ?? ""}`;
      process.stdout.write(`[${entry.status}] ${entry.id} ${entry.title}${suffix}\n`);
    }
    if (input.mode === "real") {
      if (entry.status === "PASS") {
        for (const row of testCase.closes ?? []) {
          const list = closedByCase.get(row) ?? [];
          list.push(testCase.id);
          closedByCase.set(row, list);
        }
      } else if (entry.status === "FAIL") {
        for (const invariant of testCase.invariants ?? []) {
          const list = failedCases.get(invariant) ?? [];
          list.push(testCase.id);
          failedCases.set(invariant, list);
        }
      }
    }
  }
  return { entries, closedByCase, failedCases };
}

async function runOne(
  testCase: VerificationCase,
  input: RunCasesInput & { target: ConformanceTarget },
): Promise<VerificationEntry> {
  const owners = caseOwners(testCase);
  const base = {
    id: `${input.mode === "baseline" ? "BASE:" : "REAL:"}${testCase.id}`,
    title: testCase.title,
    layer: testCase.layer,
    mode: input.mode,
    owners,
    requirement: testCase.requirement,
    // FAIL blocks in real mode; PASS ignores it; NOT_RUN is refined below.
    blocking: input.mode === "real",
    evidence: [testCase.id] as string[],
  };

  const unmet = unmetRequirements(testCase, input);
  if (unmet !== null) {
    return makeEntry({
      ...base,
      status: "NOT_RUN",
      reason: unmet,
      // A real target missing a required capability/hook must not pass --strict.
      blocking: input.mode === "real" && testCase.blockingNotRun !== false,
    });
  }

  // A short random suffix keeps case temp paths well below Windows' path
  // limits (Git worktree creation fails with '$GIT_DIR' too big on deep
  // artifact directories when the suffix is a full UUID).
  const tempDir = path.join(
    input.artifactsDir,
    "tmp",
    `${input.mode}-${testCase.id}-${randomBytes(6).toString("hex")}`,
  );
  await mkdir(tempDir, { recursive: true });
  const context: CaseContext = {
    mode: input.mode,
    target: input.target,
    composition: input.composition,
    workspaceRoot: input.workspaceRoot,
    artifactsDir: input.artifactsDir,
    tempDir,
    log(message: string): void {
      if (input.reporter === "human") process.stdout.write(`  ${message}\n`);
    },
  };

  try {
    const timeoutMs = input.caseTimeoutMs ?? 300_000;
    await withTimeout(testCase.run(context), timeoutMs, testCase.id);
    if (input.keepTemp !== true) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
    return makeEntry({ ...base, status: "PASS" });
  } catch (error) {
    if (error instanceof CaseNotRun) {
      if (input.keepTemp !== true) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
      return makeEntry({
        ...base,
        status: "NOT_RUN",
        reason: error.message,
        blocking: input.mode === "real" && testCase.blockingNotRun !== false,
      });
    }
    if (error instanceof CaseNotApplicable) {
      if (input.keepTemp !== true) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
      return makeEntry({
        ...base,
        status: "NOT_APPLICABLE",
        reason: error.message,
        blocking: false,
      });
    }
    const stack =
      error instanceof Error
        ? (error.stack ?? error.message)
        : typeof error === "string"
          ? error
          : JSON.stringify(error);
    return makeEntry({
      ...base,
      status: "FAIL",
      reason: firstLine(stack),
      detail: truncate(`temp dir: ${tempDir}\n${stack}`, 16_000),
      evidence: [testCase.id, `temp:${tempDir}`],
    });
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`case ${label} exceeded ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function caseOwners(testCase: VerificationCase): ImplementationOwner[] {
  return mergeOwners(
    testCase.owners,
    ownersForInvariants(testCase.invariants ?? []),
  );
}

function unmetRequirements(
  testCase: VerificationCase,
  input: RunCasesInput & { target: ConformanceTarget },
): string | null {
  const requires = testCase.requires;
  if (requires === undefined) return null;
  if (requires.sidecar === true && input.composition.createSidecar === undefined) {
    return "composition module does not expose createSidecar()";
  }
  for (const capability of requires.targetCapabilities ?? []) {
    const value = (input.target.capabilities as unknown as Record<string, unknown>)[capability];
    if (value !== true) {
      return `target capability '${capability}' is unavailable (${input.target.name})`;
    }
  }
  return null;
}
