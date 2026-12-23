import { spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  referenceTarget,
  runScenario,
  scenarios,
  type ConformanceTarget,
  type ScenarioResult,
} from "@violette/conformance";
import { makeEntry } from "./manifest.js";
import { ownersForInvariants } from "./owners.js";
import type {
  ImplementationOwner,
  RoutedScenarioResult,
  VerificationEntry,
} from "./types.js";

export interface FrozenConformanceRun {
  mode: "baseline" | "real";
  targetName: string;
  entries: VerificationEntry[];
  routed: RoutedScenarioResult[];
}

const DEFAULT_SCENARIO_TIMEOUT_MS = 180_000;

/**
 * Run the frozen 46-scenario suite against one target.
 *
 * Baseline runs use the frozen `referenceTarget` and are kept in a separate
 * manifest layer. Real runs use the composed target and are the only runs that
 * can count as implementation evidence.
 */
export async function runFrozenConformance(input: {
  mode: "baseline" | "real";
  target: ConformanceTarget;
  artifactsDir: string;
  timeoutMs?: number;
}): Promise<FrozenConformanceRun> {
  const baseDir = path.join(input.artifactsDir, "tmp", `conformance-${input.mode}`);
  await mkdir(baseDir, { recursive: true });
  const entries: VerificationEntry[] = [];
  const routed: RoutedScenarioResult[] = [];
  const timeoutMs = input.timeoutMs ?? DEFAULT_SCENARIO_TIMEOUT_MS;
  const prefix = input.mode === "baseline" ? "CONF-BASE" : "CONF-REAL";
  const layer = input.mode === "baseline" ? "conformance-baseline" : "conformance-real";

  // A scenario silently disappearing from the frozen export would shrink
  // coverage without failing anything. The pack is frozen at 46 scenarios.
  if (scenarios.length !== 46) {
    entries.push(
      makeEntry({
        id: `${prefix}:SCENARIO-COUNT`,
        title: "Frozen scenario count",
        layer,
        mode: input.mode,
        status: "FAIL",
        owners: ["A6"],
        requirement: "docs/contracts/TRACEABILITY.md — 46 frozen scenarios",
        reason: `expected 46 frozen scenarios, found ${scenarios.length}`,
        blocking: true,
        evidence: ["packages/conformance/src/scenarios/index.ts"],
      }),
    );
  }

  for (const scenario of scenarios) {
    const started = Date.now();
    const result = await runOne(scenario, input.target, baseDir, timeoutMs);
    const owners = ownersForInvariants(scenario.invariants);
    routed.push({
      result,
      mode: input.mode,
      owners,
      invariants: scenario.invariants,
    });
    entries.push(
      toEntry({
        id: `${prefix}:${scenario.id}`,
        title: scenario.title,
        layer,
        mode: input.mode,
        result,
        owners,
        scenarioId: scenario.id,
        invariants: scenario.invariants,
        durationMs: Date.now() - started,
      }),
    );
  }
  return { mode: input.mode, targetName: input.target.name, entries, routed };
}

async function runOne(
  scenario: (typeof scenarios)[number],
  target: ConformanceTarget,
  baseDir: string,
  timeoutMs: number,
): Promise<ScenarioResult> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<ScenarioResult>((resolve) => {
      timer = setTimeout(() => {
        resolve({
          id: scenario.id,
          title: scenario.title,
          invariants: scenario.invariants,
          status: "failed",
          durationMs: timeoutMs,
          error: `scenario exceeded ${timeoutMs} ms; a leaked child process or deadlock is likely`,
        });
      }, timeoutMs);
    });
    return await Promise.race([
      runScenario(scenario, target, baseDir),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function toEntry(input: {
  id: string;
  title: string;
  layer: "conformance-baseline" | "conformance-real";
  mode: "baseline" | "real";
  result: ScenarioResult;
  owners: ImplementationOwner[];
  scenarioId: string;
  invariants: readonly string[];
  durationMs: number;
}): VerificationEntry {
  const { result } = input;
  if (result.status === "passed") {
    return makeEntry({
      id: input.id,
      title: input.title,
      layer: input.layer,
      mode: input.mode,
      status: "PASS",
      owners: input.owners,
      requirement: `docs/contracts/TRACEABILITY.md — scenario ${input.scenarioId} (${input.invariants.join(", ")})`,
      durationMs: input.durationMs,
      blocking: false,
      evidence: [`frozen scenario:${input.scenarioId}`],
    });
  }
  if (result.status === "skipped") {
    return makeEntry({
      id: input.id,
      title: input.title,
      layer: input.layer,
      mode: input.mode,
      status: "NOT_RUN",
      owners: input.owners,
      requirement: `docs/contracts/TRACEABILITY.md — scenario ${input.scenarioId} (${input.invariants.join(", ")})`,
      reason: result.reason ?? "scenario skipped without a reason",
      durationMs: input.durationMs,
      // A real target that cannot run a required frozen scenario has not
      // produced the evidence; optional capabilities are never a strict pass.
      blocking: input.mode === "real",
      evidence: [`frozen scenario:${input.scenarioId}`],
    });
  }
  return makeEntry({
    id: input.id,
    title: input.title,
    layer: input.layer,
    mode: input.mode,
    status: "FAIL",
    owners: input.owners,
    requirement: `docs/contracts/TRACEABILITY.md — scenario ${input.scenarioId} (${input.invariants.join(", ")})`,
    reason: firstLine(result.error ?? "scenario failed"),
    detail: truncate(result.error ?? null, 12_000),
    durationMs: input.durationMs,
    blocking: true,
    evidence: [`frozen scenario:${input.scenarioId}`],
  });
}

export function baselineTarget(): ConformanceTarget {
  return referenceTarget;
}

export interface FrozenSuiteResult {
  label: string;
  packageDirectory: string;
  expectedTests: number;
  status: "PASS" | "FAIL";
  tests: number | null;
  pass: number | null;
  fail: number | null;
  skipped: number | null;
  detail: string;
}

/**
 * Run a frozen package's own `node --test` suite and verify it did not shrink.
 *
 * This makes the manifest self-contained: the 71-test main suite and the
 * 30-test adversarial suite are recorded as executable evidence, and a reduced
 * count is a failure rather than a quiet green.
 */
export function runFrozenNodeSuite(input: {
  label: string;
  packageDirectory: string;
  expectedTests: number;
  timeoutMs?: number;
}): FrozenSuiteResult {
  const result = spawnSync(
    process.execPath,
    ["--test", "test/**/*.test.ts"],
    {
      cwd: input.packageDirectory,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: input.timeoutMs ?? 180_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const tests = parseTapCount(text, "tests");
  const pass = parseTapCount(text, "pass");
  const fail = parseTapCount(text, "fail");
  const skipped = parseTapCount(text, "skipped");
  const complete =
    result.status === 0 &&
    tests === input.expectedTests &&
    pass === input.expectedTests &&
    fail === 0;
  return {
    label: input.label,
    packageDirectory: input.packageDirectory,
    expectedTests: input.expectedTests,
    status: complete ? "PASS" : "FAIL",
    tests,
    pass,
    fail,
    skipped,
    detail: complete
      ? `${input.expectedTests}/${input.expectedTests} tests passed (0 fail, ${skipped ?? 0} skipped)`
      : `expected ${input.expectedTests} passing tests; observed tests=${String(tests)} pass=${String(pass)} fail=${String(fail)} skipped=${String(skipped)} exit=${String(result.status)}${result.error === undefined ? "" : ` error=${result.error.message}`}`,
  };
}

function parseTapCount(text: string, label: string): number | null {
  const matches = [...text.matchAll(new RegExp(`^# ${label} (\\d+)$`, "gm"))];
  const last = matches.at(-1)?.[1];
  return last === undefined ? null : Number(last);
}

export function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0] ?? text;
}

export function truncate(text: string | null, max: number): string | null {
  if (text === null) return null;
  return text.length <= max ? text : `${text.slice(0, max)}\n… (truncated)`;
}
