import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ConformanceScenario,
  ConformanceTarget,
  ScenarioContext,
} from "./target.ts";
import { scenarioRequirementsMet } from "./target.ts";
import { scenarios } from "../scenarios/index.ts";

export type ScenarioStatus = "passed" | "failed" | "skipped";

export interface ScenarioResult {
  id: string;
  title: string;
  invariants: readonly string[];
  status: ScenarioStatus;
  durationMs: number;
  error?: string;
  reason?: string;
}

export const defaultBaseDir = fileURLToPath(new URL("../../.tmp/", import.meta.url));

export async function runScenario(
  scenario: ConformanceScenario,
  target: ConformanceTarget,
  baseDir: string = defaultBaseDir,
): Promise<ScenarioResult> {
  const unmet = scenarioRequirementsMet(scenario, target);
  if (unmet !== null) {
    return {
      id: scenario.id,
      title: scenario.title,
      invariants: scenario.invariants,
      status: "skipped",
      durationMs: 0,
      reason: unmet,
    };
  }

  await mkdir(baseDir, { recursive: true });
  const dir = await mkdtemp(join(baseDir, `${scenario.id}-`));
  const context: ScenarioContext = {
    target,
    dir,
    newSystem: (options = {}) => target.create({ dir, ...options }),
  };

  const started = Date.now();
  try {
    await scenario.run(context);
    return {
      id: scenario.id,
      title: scenario.title,
      invariants: scenario.invariants,
      status: "passed",
      durationMs: Date.now() - started,
    };
  } catch (error) {
    return {
      id: scenario.id,
      title: scenario.title,
      invariants: scenario.invariants,
      status: "failed",
      durationMs: Date.now() - started,
      error:
        error instanceof Error
          ? (error.stack ?? error.message)
          : JSON.stringify(error, null, 2),
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function runConformance(
  target: ConformanceTarget,
  options: { baseDir?: string; only?: readonly string[] } = {},
): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  for (const scenario of scenarios) {
    if (options.only !== undefined && !options.only.includes(scenario.id)) continue;
    results.push(await runScenario(scenario, target, options.baseDir ?? defaultBaseDir));
  }
  return results;
}

export { scenarios };
