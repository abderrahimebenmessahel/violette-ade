import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import {
  compileWithDefaults,
  externalWrite,
  proposeWrite,
  startRun,
} from "@novaade/conformance";
import type { ConformanceSystem, ConformanceTarget } from "@novaade/conformance";
import { makeEntry } from "./manifest.js";
import { PipeRpcClient } from "./pipe-client.js";
import type { SkeletonComposition, VerificationEntry } from "./types.js";

export interface PerformanceMeasurement {
  id: string;
  mode: "baseline" | "real" | "static";
  measuredAt: string;
  values: Record<string, number | string | boolean | null>;
  budget: null;
  note: string;
}

export interface PerformanceRun {
  entries: VerificationEntry[];
  measurements: PerformanceMeasurement[];
}

function measurement(
  id: string,
  mode: PerformanceMeasurement["mode"],
  values: PerformanceMeasurement["values"],
  note: string,
): PerformanceMeasurement {
  return {
    id,
    mode,
    measuredAt: new Date().toISOString(),
    values,
    budget: null,
    note: `${note} No budget is asserted: the frozen contract establishes no performance target.`,
  };
}

/**
 * Measure startup verification, Compile cost, sidecar memory, and recovery.
 *
 * The measurements are evidence, not a pass/fail budget. Entries fail only if
 * the measurement itself could not be taken.
 */
export async function runPerformance(input: {
  mode: "baseline" | "real";
  target: ConformanceTarget;
  composition: SkeletonComposition;
  workspaceRoot: string;
  artifactsDir: string;
}): Promise<PerformanceRun> {
  const entries: VerificationEntry[] = [];
  const measurements: PerformanceMeasurement[] = [];
  const dir = path.join(input.artifactsDir, "tmp", `performance-${input.mode}`);
  // Measurements must not depend on a branch left by a previous run.
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const mode = input.mode;

  let system: ConformanceSystem | null = await input.target.create({ dir });
  let startupEntryRecorded = false;
  try {
    await startRun(system);
    const appendStart = Date.now();
    for (let index = 0; index < 200; index += 1) {
      await system.appendSessionSummary({ summary: `perf-row-${index}` });
    }
    const appendMs = Date.now() - appendStart;
    const metric = await system.sizeMetric();
    if (metric.rows < 200 || metric.bytes <= 0) {
      throw new Error(
        `performance probe observed no durable growth: rows=${metric.rows} bytes=${metric.bytes}`,
      );
    }
    await system.dispose();
    system = null;

    const reopenStart = Date.now();
    system = await input.target.create({ dir });
    const reopenMs = Date.now() - reopenStart;
    const cost = await system.verificationCost();
    const startup = measurement(
      "PERF-STARTUP-VERIFICATION",
      mode,
      {
        branchBytes: metric.bytes,
        rows: metric.rows,
        appendMs,
        reopenMs,
        reportedCostBytes: cost.bytes,
        reportedCostRows: cost.rows,
        reportedCostDurationMs: cost.durationMs,
      },
      "Measured after appending 200 session-summary rows to a fresh branch.",
    );
    measurements.push(startup);
    entries.push(
      makeEntry({
        id: `${mode === "baseline" ? "BASE:" : "REAL:"}PERF-01`,
        title: "Startup verification cost on a 200-row branch",
        layer: "performance",
        mode,
        status: "PASS",
        owners: ["A6"],
        requirement: "CANON-12 / L6 — startup cost is measured, no target asserted",
        detail: JSON.stringify(startup.values),
        blocking: false,
        evidence: ["artifacts/verification/performance.json"],
      }),
    );
    startupEntryRecorded = true;

    const snapshot = await system.attestCanonSnapshot();
    const compileStart = Date.now();
    const compiled = await compileWithDefaults(system, "performance probe");
    const compileMs = Date.now() - compileStart;
    if (compiled.promptBytes <= 0 || compiled.prompt.length === 0) {
      throw new Error("performance probe compiled an empty prompt");
    }
    const compile = measurement(
      "PERF-COMPILE",
      mode,
      {
        compileMs,
        promptBytes: Buffer.byteLength(compiled.prompt, "utf8"),
        promptBytesReported: compiled.promptBytes,
        estimatedTokens: compiled.estimatedTokens,
        rows: snapshot.rowCount,
        resultHash: compiled.resultHash,
      },
      "Pure Compile over the attested snapshot.",
    );
    measurements.push(compile);
    entries.push(
      makeEntry({
        id: `${mode === "baseline" ? "BASE:" : "REAL:"}PERF-02`,
        title: "Compile time and prompt size",
        layer: "performance",
        mode,
        status: "PASS",
        owners: ["A6", "A2"],
        requirement: "CMP-11 / L6 — Compile is measured, token estimate remains advisory",
        detail: JSON.stringify(compile.values),
        blocking: false,
        evidence: ["artifacts/verification/performance.json"],
      }),
    );
  } catch (error) {
    entries.push(
      makeEntry({
        // If startup already succeeded, this failure belongs to Compile; never
        // emit a duplicate PERF-01 id.
        id: `${mode === "baseline" ? "BASE:" : "REAL:"}${startupEntryRecorded ? "PERF-02" : "PERF-01"}`,
        title: startupEntryRecorded
          ? "Compile measurement"
          : "Startup verification / Compile measurement",
        layer: "performance",
        mode,
        status: "FAIL",
        owners: ["A6"],
        requirement: "A6 objective 5 — measure startup verification and Compile",
        reason: error instanceof Error ? error.message : String(error),
        blocking: input.mode === "real",
        evidence: [],
      }),
    );
  } finally {
    await system?.dispose().catch(() => undefined);
  }

  // Sidecar memory (requires a launcher; the reference composition supplies one).
  if (input.composition.createSidecar === undefined) {
    entries.push(
      makeEntry({
        id: `${mode === "baseline" ? "BASE:" : "REAL:"}PERF-03`,
        title: "Sidecar memory",
        layer: "performance",
        mode,
        status: "NOT_RUN",
        owners: ["A3", "A6"],
        requirement: "A6 objective 5 — sidecar memory",
        reason: "composition module does not expose createSidecar()",
        blocking: false,
      }),
    );
  } else {
    let client: PipeRpcClient | null = null;
    try {
      const sidecarDir = path.join(dir, "sidecar");
      await mkdir(sidecarDir, { recursive: true });
      const spec = await input.composition.createSidecar({
        dir: sidecarDir,
        projectId: "novaade-project",
        taskId: "task-1",
      });
      client = PipeRpcClient.spawn(spec);
      await client.initialize();
      await new Promise((resolve) => setTimeout(resolve, 750));
      const pid = client.child.pid;
      const rss = pid === undefined ? null : readProcessRssBytes(pid);
      const sidecar = measurement(
        "PERF-SIDECAR-MEMORY",
        mode,
        {
          pid: pid ?? null,
          workingSetBytes: rss,
          measuredAfterMs: 750,
          referenceFakes: input.composition.kind === "reference",
        },
        "Resident set after initialize.",
      );
      measurements.push(sidecar);
      entries.push(
        makeEntry({
          id: `${mode === "baseline" ? "BASE:" : "REAL:"}PERF-03`,
          title: "Sidecar memory",
          layer: "performance",
          mode,
          status: rss === null ? "NOT_RUN" : "PASS",
          owners: ["A3", "A6"],
          requirement: "A6 objective 5 — sidecar memory",
          ...(rss === null ? { reason: "working set could not be read for the sidecar pid" } : {}),
          detail: JSON.stringify(sidecar.values),
          blocking: false,
          evidence: ["artifacts/verification/performance.json"],
        }),
      );
    } catch (error) {
      entries.push(
        makeEntry({
          id: `${mode === "baseline" ? "BASE:" : "REAL:"}PERF-03`,
          title: "Sidecar memory",
          layer: "performance",
          mode,
          status: "FAIL",
          owners: ["A3", "A6"],
          requirement: "A6 objective 5 — sidecar memory",
          reason: error instanceof Error ? error.message : String(error),
          blocking: input.mode === "real",
          evidence: [],
        }),
      );
    } finally {
      await client?.close().catch(() => undefined);
    }
  }

  // Recovery time from a real crash point, when the target can inject one.
  if (input.target.capabilities.crashInjection !== true) {
    entries.push(
      makeEntry({
        id: `${mode === "baseline" ? "BASE:" : "REAL:"}PERF-04`,
        title: "Recovery time after crash",
        layer: "performance",
        mode,
        status: "NOT_RUN",
        owners: ["A4", "A6"],
        requirement: "REC-1..REC-13 / A6 objective 5 — recovery time",
        reason: "target does not expose crash injection",
        blocking: false,
      }),
    );
  } else {
    const crashDir = path.join(dir, "recovery");
    let crashed: Awaited<ReturnType<ConformanceTarget["create"]>> | null = null;
    try {
      crashed = await input.target.create({
        dir: crashDir,
        crashAt: "tool.after_started_persist",
      });
      const baseHash = await externalWrite(crashed, "recovery.txt", "base\n");
      await startRun(crashed);
      const proposal = await proposeWrite(crashed, "recovery.txt", "planned\n", baseHash);
      await crashed.decide({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
      });
      let crashedCleanly = false;
      try {
        await crashed.execute({
          toolCallId: proposal.toolCallId,
          proposalHash: proposal.proposalHash,
        });
      } catch {
        crashedCleanly = true;
      }
      if (!crashedCleanly) throw new Error("the configured crash point did not fire");
      const recoveryStart = Date.now();
      const recovered = await input.target.create({ dir: crashDir });
      try {
        const recoveryMs = Date.now() - recoveryStart;
        // Prove the configured crash actually left an unresolved outcome; an
        // ordinary validation error is not a crash measurement.
        const recoveredEvents = await recovered.events();
        const unknown = recoveredEvents.filter(
          (event) => event.type === "tool.outcome_unknown",
        );
        const aborted = recoveredEvents.filter((event) => event.type === "tool.aborted");
        if (unknown.length === 0 && aborted.length === 0) {
          throw new Error(
            "the configured crash point did not produce a durable outcome_unknown or aborted row",
          );
        }
        const recovery = measurement(
          "PERF-RECOVERY",
          mode,
          {
            recoveryMs,
            runState: recovered.runState(),
            unresolved: recovered.unresolvedToolCallIds().length,
          },
          "Measured from crash observation to an initialized recovery system.",
        );
        measurements.push(recovery);
        entries.push(
          makeEntry({
            id: `${mode === "baseline" ? "BASE:" : "REAL:"}PERF-04`,
            title: "Recovery time after crash",
            layer: "performance",
            mode,
            status: "PASS",
            owners: ["A4", "A6"],
            requirement: "REC-1..REC-13 / A6 objective 5 — recovery time",
            detail: JSON.stringify(recovery.values),
            blocking: false,
            evidence: ["artifacts/verification/performance.json"],
          }),
        );
      } finally {
        await recovered.dispose().catch(() => undefined);
      }
    } catch (error) {
      entries.push(
        makeEntry({
          id: `${mode === "baseline" ? "BASE:" : "REAL:"}PERF-04`,
          title: "Recovery time after crash",
          layer: "performance",
          mode,
          status: "FAIL",
          owners: ["A4", "A6"],
          requirement: "REC-1..REC-13 / A6 objective 5 — recovery time",
          reason: error instanceof Error ? error.message : String(error),
          blocking: input.mode === "real",
          evidence: [],
        }),
      );
    } finally {
      await crashed?.dispose().catch(() => undefined);
    }
  }

  return { entries, measurements };
}

function readProcessRssBytes(pid: number): number | null {
  try {
    if (process.platform === "win32") {
      const result = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${pid} -ErrorAction Stop).WorkingSet64`,
        ],
        { encoding: "utf8", shell: false, windowsHide: true, timeout: 15_000 },
      );
      if (result.status !== 0) return null;
      const value = Number(String(result.stdout).trim());
      return Number.isFinite(value) && value > 0 ? value : null;
    }
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    return match?.[1] === undefined ? null : Number(match[1]) * 1024;
  } catch {
    return null;
  }
}
