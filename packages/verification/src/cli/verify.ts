#!/usr/bin/env node
/**
 * A6 verification CLI.
 *
 * Layers:
 *   toolchain   exact Node/npm pin
 *   security    static egress/secret/shim scans + optional real-provider NOT_RUN
 *   conformance frozen 46-scenario suite (baseline fakes and/or real composition)
 *   integration real composition flows and crash/recovery matrix
 *   e2e         packaged Windows lifecycle checks
 *   performance measurements (no budgets)
 *
 * Baseline (frozen reference fakes) and real results are separate manifest
 * entries. A real row is never promoted from a baseline pass.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runCases } from "../cases.js";
import {
  CONFORMANCE_2_1_EXPECTED_TESTS,
  evaluateCommandCaseGate,
  evaluateCommandChecklist,
  type CommandChecklistResult,
} from "../command.js";
import { createReferenceComposition } from "../composition/reference.js";
import { assertRealTarget, loadRealComposition } from "../composition/load.js";
import {
  baselineTarget,
  runFrozenConformance,
  runFrozenNodeSuite,
} from "../conformance.js";
import { discoverPackagedApp } from "../e2e.js";
import {
  createManifest,
  makeEntry,
  summarize,
  validateManifest,
  writeManifest,
} from "../manifest.js";
import { ownersForInvariants } from "../owners.js";
import { runPerformance } from "../performance.js";
import { runStaticSecurityChecks } from "../security.js";
import { checkToolchain } from "../toolchain.js";
import {
  assessTraceability,
  loadLimitations,
  loadTraceability,
} from "../traceability.js";
import type {
  RoutedScenarioResult,
  SkeletonComposition,
  VerificationCase,
  VerificationEntry,
} from "../types.js";
import { discoverWorkspaces, findWorkspaceRoot } from "../workspaces.js";

type LayerName = "conformance" | "integration" | "e2e" | "security" | "performance";
const ALL_LAYERS: readonly LayerName[] = [
  "conformance",
  "integration",
  "e2e",
  "security",
  "performance",
];

interface Options {
  only: Set<LayerName>;
  mode: "auto" | "baseline" | "real";
  compositionPath: string | null;
  outDir: string;
  strict: boolean;
  ci: boolean;
  reporter: "human" | "json";
  keepTemp: boolean;
  scenarioTimeoutMs: number;
  caseTimeoutMs: number;
  caseFilter: Set<string> | null;
  excludeCaseFilter: Set<string> | null;
}

function takeValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parseOptions(argv: readonly string[]): Options {
  const only = new Set<LayerName>();
  let mode: Options["mode"] = "auto";
  let compositionPath: string | null = null;
  let outDir = "artifacts/verification";
  let strict = false;
  let ci = false;
  let reporter: "human" | "json" = "human";
  let keepTemp = false;
  let scenarioTimeoutMs = 180_000;
  let caseTimeoutMs = 300_000;
  let caseFilter: Set<string> | null = null;
  let excludeCaseFilter: Set<string> | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) break;
    switch (arg) {
      case "--only": {
        const value = takeValue(argv, index + 1, "--only");
        for (const token of value.split(",")) {
          const name = token.trim() as LayerName;
          if (!ALL_LAYERS.includes(name)) throw new Error(`unknown layer: ${token}`);
          only.add(name);
        }
        index += 1;
        break;
      }
      case "--mode": {
        const value = takeValue(argv, index + 1, "--mode");
        if (value !== "auto" && value !== "baseline" && value !== "real") {
          throw new Error("--mode must be auto, baseline, or real");
        }
        mode = value;
        index += 1;
        break;
      }
      case "--composition":
        compositionPath = takeValue(argv, index + 1, "--composition");
        index += 1;
        break;
      case "--out":
        outDir = takeValue(argv, index + 1, "--out");
        index += 1;
        break;
      case "--strict":
        strict = true;
        break;
      case "--ci":
        ci = true;
        reporter = "json";
        break;
      case "--reporter": {
        const value = takeValue(argv, index + 1, "--reporter");
        if (value !== "human" && value !== "json") throw new Error("--reporter must be human or json");
        reporter = value;
        index += 1;
        break;
      }
      case "--keep-temp":
        keepTemp = true;
        break;
      case "--case": {
        const value = takeValue(argv, index + 1, "--case");
        const names = value
          .split(",")
          .map(token => token.trim())
          .filter(token => token.length > 0);
        if (names.length === 0) throw new Error("--case requires at least one case id");
        caseFilter = new Set([...(caseFilter ?? []), ...names]);
        index += 1;
        break;
      }
      case "--exclude-case": {
        const value = takeValue(argv, index + 1, "--exclude-case");
        const names = value
          .split(",")
          .map(token => token.trim())
          .filter(token => token.length > 0);
        if (names.length === 0) throw new Error("--exclude-case requires at least one case id");
        excludeCaseFilter = new Set([...(excludeCaseFilter ?? []), ...names]);
        index += 1;
        break;
      }
      case "--scenario-timeout-ms": {
        const value = Number(takeValue(argv, index + 1, "--scenario-timeout-ms"));
        if (!Number.isFinite(value) || value <= 0) {
          throw new Error("--scenario-timeout-ms must be a positive number");
        }
        scenarioTimeoutMs = value;
        index += 1;
        break;
      }
      case "--case-timeout-ms": {
        const value = Number(takeValue(argv, index + 1, "--case-timeout-ms"));
        if (!Number.isFinite(value) || value <= 0) {
          throw new Error("--case-timeout-ms must be a positive number");
        }
        caseTimeoutMs = value;
        index += 1;
        break;
      }
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (only.size === 0) for (const layer of ALL_LAYERS) only.add(layer);
  return {
    only,
    mode,
    compositionPath,
    outDir,
    strict,
    ci,
    reporter,
    keepTemp,
    scenarioTimeoutMs,
    caseTimeoutMs,
    caseFilter,
    excludeCaseFilter,
  };
}

function printHelp(): void {
  process.stdout.write(
    `Violette ADE A6 verification

  --only conformance,integration,e2e,security,performance   (default: all)
  --mode auto|baseline|real                                 (default: auto)
  --composition <path>                                      real composition module
  --out <dir>                                               default artifacts/verification
  --strict                                                  NOT_RUN blocks the exit code
  --ci                                                      JSON reporter
  --reporter human|json
  --keep-temp                                               preserve per-case temp dirs
  --case <id[,id...]>                                       run only these integration/E2E case ids
  --exclude-case <id[,id...]>                               skip these integration/E2E case ids
  --scenario-timeout-ms <ms>                                per frozen scenario (default 180000)
  --case-timeout-ms <ms>                                    per integration/E2E case (default 300000)
`,
  );
}

function filterCases(
  cases: VerificationCase[],
  include: Set<string> | null,
  exclude: Set<string> | null,
): VerificationCase[] {
  return cases.filter(testCase => {
    if (include !== null && !include.has(testCase.id)) return false;
    if (exclude !== null && exclude.has(testCase.id)) return false;
    return true;
  });
}

async function loadCases(root: string, layer: "integration" | "e2e"): Promise<VerificationCase[]> {
  const file = path.join(root, "tests", "dist", layer, "index.js");
  if (!existsSync(file)) {
    throw new Error(
      `${file} is missing; run \`npm run build\` before the verification CLI`,
    );
  }
  const loaded = (await import(pathToFileURL(file).href)) as { cases?: unknown };
  if (!Array.isArray(loaded.cases)) {
    throw new Error(`${file} must export a cases array`);
  }
  return loaded.cases as VerificationCase[];
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const workspaceRoot = findWorkspaceRoot(process.cwd());
  const artifactsDir = path.resolve(workspaceRoot, options.outDir);
  await mkdir(path.join(artifactsDir, "tmp"), { recursive: true });
  const workspaces = discoverWorkspaces(workspaceRoot);
  const entries: VerificationEntry[] = [];

  const toolchain = checkToolchain();
  entries.push(
    makeEntry({
      id: "TOOLCHAIN",
      title: "Exact Node/npm toolchain",
      layer: "toolchain",
      mode: "static",
      status: toolchain.ok ? "PASS" : "FAIL",
      owners: ["A6"],
      requirement: "A6 objective 1 — Node 22.24.0 / npm 10.9.9",
      ...(toolchain.ok
        ? { detail: `node ${toolchain.node}, npm ${toolchain.npm}` }
        : { reason: toolchain.problems.join("; ") }),
      blocking: true,
      evidence: ["scripts/toolchain.mjs"],
    }),
  );

  if (options.only.has("security")) {
    const security = runStaticSecurityChecks({ workspaceRoot, workspaces, artifactsDir });
    entries.push(...security.entries);
    await writeJson(path.join(artifactsDir, "security.json"), {
      generatedAt: new Date().toISOString(),
      profiles: security.profiles,
      findings: security.findings,
    });
  }

  // Baseline composition always exists; the real composition is discovered.
  const baselineComposition = createReferenceComposition(workspaceRoot);
  let realComposition: SkeletonComposition | null = null;
  let realCompositionSource: string | null = null;
  let realTarget: import("@violette/conformance").ConformanceTarget | null = null;
  let realTargetName: string | null = null;
  let compositionError: string | null = null;
  if (options.mode !== "baseline") {
    try {
      const resolved = await loadRealComposition({
        workspaceRoot,
        explicitPath: options.compositionPath,
      });
      if (resolved !== null) {
        const candidate = resolved.composition;
        const target = await candidate.createTarget({ workspaceRoot });
        assertRealTarget(target, resolved.source ?? candidate.name);
        realComposition = candidate;
        realCompositionSource = resolved.source;
        realTarget = target;
        realTargetName = target.name;
      }
    } catch (error) {
      compositionError = error instanceof Error ? error.message : String(error);
      entries.push(
        makeEntry({
          id: "COMPOSITION",
          title: "Load the real integrated composition",
          layer: "build",
          mode: "real",
          status: "FAIL",
          owners: ["COORDINATOR"],
          requirement: "A6 objective 2 — run the frozen ConformanceTarget against the real composition",
          reason: compositionError,
          blocking: true,
          evidence: ["packages/verification/src/composition/load.ts"],
        }),
      );
    }
  }

  const routed: RoutedScenarioResult[] = [];
  const baselineRequested = options.mode !== "real";
  const realRequested = options.mode !== "baseline";

  if (options.only.has("conformance")) {
    for (const suite of [
      {
        label: "main conformance suite",
        packageDirectory: path.join(workspaceRoot, "packages", "conformance"),
        expectedTests: 71,
        id: "FROZEN-SUITE-MAIN",
      },
      {
        label: "adversarial regression suite",
        packageDirectory: path.join(workspaceRoot, "packages", "conformance-adversarial"),
        expectedTests: 30,
        id: "FROZEN-SUITE-ADVERSARIAL",
      },
      {
        label: "contract 2.1.0 command-tool suite",
        packageDirectory: path.join(workspaceRoot, "packages", "conformance-2.1"),
        expectedTests: 22,
        id: "CONFORMANCE-2_1",
      },
    ]) {
      const result = runFrozenNodeSuite(suite);
      entries.push(
        makeEntry({
          id: suite.id,
          title: `Frozen ${suite.label} (node --test)`,
          layer: "conformance-baseline",
          mode: "baseline",
          status: result.status,
          owners: ["A6"],
          requirement: "docs/contracts/TRACEABILITY.md — frozen executable evidence set",
          ...(result.status === "PASS"
            ? { detail: result.detail }
            : { reason: result.detail }),
          blocking: result.status === "FAIL",
          evidence: [path.relative(workspaceRoot, suite.packageDirectory).split(path.sep).join("/")],
        }),
      );
    }
  }

  if (options.only.has("conformance") && baselineRequested) {
    const run = await runFrozenConformance({
      mode: "baseline",
      target: baselineTarget(),
      artifactsDir,
      timeoutMs: options.scenarioTimeoutMs,
    });
    entries.push(...run.entries);
    routed.push(...run.routed);
  }

  if (options.only.has("conformance") && realRequested) {
    if (realComposition === null) {
      entries.push(
        makeEntry({
          id: "CONF-REAL",
          title: "Frozen conformance suite against the real composition",
          layer: "conformance-real",
          mode: "real",
          status: "NOT_RUN",
          owners: ["COORDINATOR"],
          requirement: "A6 objective 2 — real implementation conformance",
          reason:
            compositionError ??
            "no real composition module was discovered (set VIOLETTE_COMPOSITION_MODULE or declare violette.walkingSkeletonComposition in a workspace package)",
          blocking: true,
          evidence: ["docs/contracts/TRACEABILITY.md"],
        }),
      );
    } else {
      if (realTarget === null) throw new Error("real composition has no target");
      const run = await runFrozenConformance({
        mode: "real",
        target: realTarget,
        artifactsDir,
        timeoutMs: options.scenarioTimeoutMs,
      });
      entries.push(...run.entries);
      routed.push(...run.routed);
    }
  }

  let integrationCases: VerificationCase[] = [];
  let e2eCases: VerificationCase[] = [];
  let allIntegrationCases: VerificationCase[] | null = null;
  let allE2eCases: VerificationCase[] | null = null;
  try {
    if (options.only.has("integration")) {
      allIntegrationCases = await loadCases(workspaceRoot, "integration");
      integrationCases = filterCases(
        allIntegrationCases,
        options.caseFilter,
        options.excludeCaseFilter,
      );
    }
    if (options.only.has("e2e")) {
      allE2eCases = await loadCases(workspaceRoot, "e2e");
      e2eCases = filterCases(
        allE2eCases,
        options.caseFilter,
        options.excludeCaseFilter,
      );
    }
    if (options.caseFilter !== null && integrationCases.length === 0 && e2eCases.length === 0) {
      throw new Error(`--case matched no loaded case: ${[...options.caseFilter].join(",")}`);
    }
  } catch (error) {
    entries.push(
      makeEntry({
        id: "TESTS-BUILD",
        title: "Load compiled A6 cases",
        layer: "build",
        mode: "static",
        status: "FAIL",
        owners: ["A6"],
        requirement: "A6 objective 3/4 — executable integration and E2E tests",
        reason: error instanceof Error ? error.message : String(error),
        blocking: true,
      }),
    );
  }

  // Command-tool (contract 2.1.0) case gate and traceability checklist. These
  // are separate from the frozen count gates (71/30/46 and conformance-2.1=22),
  // which remain unchanged in the conformance section above.
  let commandChecklist: CommandChecklistResult | null = null;
  if (allIntegrationCases !== null || allE2eCases !== null) {
    const gate = evaluateCommandCaseGate({
      ...(allIntegrationCases === null
        ? {}
        : { integrationCaseIds: allIntegrationCases.map((testCase) => testCase.id) }),
      ...(allE2eCases === null
        ? {}
        : { e2eCaseIds: allE2eCases.map((testCase) => testCase.id) }),
    });
    entries.push(
      makeEntry({
        id: "COMMAND-CASE-GATE",
        title: "Command-tool case IDs and count gates (INT-CMD-01..18, E2E-CMD-01..06)",
        layer: "build",
        mode: "static",
        status: gate.ok ? "PASS" : "FAIL",
        owners: ["C5", "A6"],
        requirement:
          "ADR-0006 §6.2 / C5 — command cases exist with new IDs; frozen count gates 71/30/46 and conformance-2.1 22 unchanged",
        ...(gate.ok
          ? {
              detail: `observed ${gate.observedIntegration}/${gate.expectedIntegration} command integration case(s) and ${gate.observedE2e}/${gate.expectedE2e} command E2E case(s); frozen suite gates unchanged (71/30/46; 2.1 suite ${CONFORMANCE_2_1_EXPECTED_TESTS})`,
            }
          : { reason: gate.problems.join("; ") }),
        blocking: true,
        evidence: [
          "packages/verification/src/command.ts",
          "tests/integration/command.ts",
          "tests/e2e/command.ts",
        ],
      }),
    );
    commandChecklist = evaluateCommandChecklist({
      ...(allIntegrationCases === null
        ? {}
        : { integrationCaseIds: allIntegrationCases.map((testCase) => testCase.id) }),
      ...(allE2eCases === null
        ? {}
        : { e2eCaseIds: allE2eCases.map((testCase) => testCase.id) }),
    });
    await writeJson(path.join(artifactsDir, "command-checklist.json"), {
      generatedAt: new Date().toISOString(),
      ...commandChecklist,
    });
    const covered = commandChecklist.items.filter((item) => item.status === "covered").length;
    const deferred = commandChecklist.items.filter((item) => item.status === "deferred").length;
    entries.push(
      makeEntry({
        id: "COMMAND-CHECKLIST",
        title: "Contract 2.1.0 command-tool traceability checklist (CMD-V01..CMD-V16)",
        layer: "build",
        mode: "static",
        status: commandChecklist.ok ? "PASS" : "FAIL",
        owners: ["C5", "A6"],
        requirement:
          "ADR-0006 §6.2 / C5 — 2.1.0 command-tool items map to executable evidence; frozen 2.0.0 traceability matrix unchanged",
        ...(commandChecklist.ok
          ? {
              detail: `${covered} covered / ${deferred} deferred CMD-V item(s); conformance-2.1 suite ${CONFORMANCE_2_1_EXPECTED_TESTS} tests; frozen 71/30/46 unchanged`,
            }
          : { reason: commandChecklist.problems.join("; ") }),
        blocking: true,
        evidence: [
          "packages/verification/src/command.ts",
          "artifacts/verification/command-checklist.json",
        ],
      }),
    );
  }

  let closedByCase = new Map<string, string[]>();
  let failedCases = new Map<string, string[]>();

  if (options.only.has("integration")) {
    if (baselineRequested) {
      const run = await runCases({
        cases: integrationCases,
        mode: "baseline",
        composition: baselineComposition,
        workspaceRoot,
        artifactsDir,
        reporter: options.reporter,
        keepTemp: options.keepTemp,
        caseTimeoutMs: options.caseTimeoutMs,
      });
      entries.push(...run.entries);
    }
    if (realRequested) {
      if (realComposition === null) {
        entries.push(
          makeEntry({
            id: "REAL:INT-COMPOSITION",
            title: "Integration matrix against the real composition",
            layer: "integration",
            mode: "real",
            status: "NOT_RUN",
            owners: ["COORDINATOR"],
            requirement: "A6 objective 3 — real integration and crash matrix",
            reason: compositionError ?? "no real composition module",
            blocking: true,
            evidence: ["tests/integration/index.ts"],
          }),
        );
        for (const testCase of integrationCases) {
          entries.push(notRunCaseEntry(testCase, "real", compositionError ?? "no real composition module"));
        }
      } else {
        if (realTarget === null) throw new Error("real composition has no target");
        const run = await runCases({
          cases: integrationCases,
          mode: "real",
          composition: realComposition,
          target: realTarget,
          workspaceRoot,
          artifactsDir,
          reporter: options.reporter,
          keepTemp: options.keepTemp,
          caseTimeoutMs: options.caseTimeoutMs,
        });
        entries.push(...run.entries);
        closedByCase = run.closedByCase;
        failedCases = run.failedCases;
      }
    }
  }

  if (options.only.has("e2e") && !realRequested) {
    entries.push(
      makeEntry({
        id: "E2E-BASELINE",
        title: "Packaged Windows E2E requires real mode",
        layer: "e2e",
        mode: "baseline",
        status: "NOT_APPLICABLE",
        owners: ["A6"],
        requirement: "A6 objective 4 — packaged Windows E2E",
        reason: "the baseline reference fakes have no packaged application; use --mode real",
        blocking: false,
      }),
    );
  }

  if (options.only.has("e2e") && realRequested) {
    const discovery = discoverPackagedApp({
      workspaceRoot,
      composition: realComposition ?? baselineComposition,
    });
    if (realComposition === null) {
      entries.push(
        makeEntry({
          id: "REAL:E2E-COMPOSITION",
          title: "Packaged Windows E2E against the real composition",
          layer: "e2e",
          mode: "real",
          status: "NOT_RUN",
          owners: ["COORDINATOR", "A5"],
          requirement: "A6 objective 4 — packaged Windows E2E",
          reason: "no real composition module",
          blocking: true,
          evidence: ["tests/e2e/index.ts"],
        }),
      );
      for (const testCase of e2eCases) {
        entries.push(notRunCaseEntry(testCase, "real", "no real composition module"));
      }
    } else if (discovery.app === null) {
      const windows = process.platform === "win32";
      // Before Shell Integration there is no packaged app, so the packaged
      // cases are honestly NOT_RUN. The final packaged CI job sets
      // VIOLETTE_REQUIRE_PACKAGED_APP=1, which makes the absence blocking. An
      // app that exists but lacks the control surface FAILS in the case body;
      // it is never skipped.
      const requireApp = process.env["VIOLETTE_REQUIRE_PACKAGED_APP"] === "1";
      for (const testCase of e2eCases) {
        entries.push(notRunCaseEntry(testCase, "real", discovery.reason, requireApp));
      }
      entries.push(
        makeEntry({
          id: "E2E-PACKAGED-APP",
          title: "Packaged Windows application discovery",
          layer: "e2e",
          mode: "real",
          status: windows ? "NOT_RUN" : "NOT_APPLICABLE",
          owners: ["A5", "A6"],
          requirement: "A6 objective 4 — unsigned packaged Windows E2E",
          reason: discovery.reason,
          blocking: windows && requireApp,
          evidence: ["packages/verification/src/e2e.ts"],
        }),
      );
    } else {
      if (realTarget === null) throw new Error("real composition has no target");
      const run = await runCases({
        cases: e2eCases,
        mode: "real",
        composition: realComposition,
        target: realTarget,
        workspaceRoot,
        artifactsDir,
        reporter: options.reporter,
        keepTemp: options.keepTemp,
        caseTimeoutMs: options.caseTimeoutMs,
      });
      entries.push(...run.entries);
      closedByCase = new Map([...closedByCase, ...run.closedByCase]);
      failedCases = new Map([...failedCases, ...run.failedCases]);
    }
  }

  if (options.only.has("performance")) {
    if (baselineRequested) {
      const baselineTargetForPerf = await baselineComposition.createTarget({ workspaceRoot });
      const perf = await runPerformance({
        mode: "baseline",
        target: baselineTargetForPerf,
        composition: baselineComposition,
        workspaceRoot,
        artifactsDir,
      });
      entries.push(...perf.entries);
      await writeJson(path.join(artifactsDir, "performance.json"), {
        generatedAt: new Date().toISOString(),
        measurements: perf.measurements,
      });
    }
    if (realRequested) {
      if (realComposition === null) {
        entries.push(
          makeEntry({
            id: "REAL:PERF",
            title: "Real-composition performance measurements",
            layer: "performance",
            mode: "real",
            status: "NOT_RUN",
            owners: ["A6"],
            requirement: "L6 / A6 objective 5 — performance measurements",
            reason: "no real composition module",
            blocking: true,
          }),
        );
      } else {
        if (realTarget === null) throw new Error("real composition has no target");
        const perf = await runPerformance({
          mode: "real",
          target: realTarget,
          composition: realComposition,
          workspaceRoot,
          artifactsDir,
        });
        entries.push(...perf.entries);
        await writeJson(path.join(artifactsDir, "performance-real.json"), {
          generatedAt: new Date().toISOString(),
          measurements: perf.measurements,
        });
      }
    }
  }

  // Every selected layer must have produced at least one entry. This prevents
  // `--only <layer>` from returning a green manifest that never mentions it.
  const layerGroups: Record<LayerName, string[]> = {
    conformance: ["conformance-baseline", "conformance-real"],
    integration: ["integration"],
    e2e: ["e2e"],
    security: ["security"],
    performance: ["performance"],
  };
  for (const layer of options.only) {
    const produced = entries.some((entry) => layerGroups[layer].includes(entry.layer));
    if (!produced) {
      entries.push(
        makeEntry({
          id: `LAYER-MISSING:${layer}`,
          title: `Selected layer ${layer} produced no evidence`,
          layer: "build",
          mode: "static",
          status: "FAIL",
          owners: ["A6"],
          requirement: "A6 verification topology — every requested layer is executed or explicitly reported",
          reason: `--only ${layer} selected but no entry with layer ${layerGroups[layer].join("/")} was produced`,
          blocking: true,
        }),
      );
    }
  }

  // Traceability report: frozen rows + real evidence only.
  const traceabilityRows = loadTraceability(workspaceRoot);
  const limitations = loadLimitations(workspaceRoot);
  const assessment = assessTraceability({
    rows: traceabilityRows,
    scenarioResults: routed.map((entry) => ({
      mode: entry.mode,
      status: entry.result.status,
      invariants: entry.result.invariants,
      id: entry.result.id,
    })),
    closedByCase,
    failedCases,
  });
  const uncoveredOrPartial = traceabilityRows.filter(
    (row) => row.status === "uncovered" || row.status === "partial",
  );
  await writeJson(path.join(artifactsDir, "traceability.json"), {
    generatedAt: new Date().toISOString(),
    contractVersion: "2.0.0",
    rows: assessment.map((item) => ({
      id: item.row.id,
      frozenStatus: item.row.status,
      frozenDetail: item.row.statusDetail,
      owners: item.row.owners,
      realStatus: item.realStatus,
      realEvidence: item.realEvidence,
    })),
    partialOrUncovered: uncoveredOrPartial.map((row) => ({
      id: row.id,
      status: row.status,
      owners: row.owners,
      detail: row.statusDetail,
    })),
    limitations,
    ...(commandChecklist === null
      ? {}
      : {
          commandChecklist: {
            contractVersion: commandChecklist.contractVersion,
            ok: commandChecklist.ok,
            covered: commandChecklist.items.filter((item) => item.status === "covered").length,
            deferred: commandChecklist.items.filter((item) => item.status === "deferred").length,
            total: commandChecklist.items.length,
            problems: commandChecklist.problems,
          },
        }),
  });
  const expectedPartialOrUncovered = [
    "TOOL-11",
    "FS-9",
    "REC-14",
    "CANON-1c",
    "CANON-5",
    "CANON-13",
    "TRANS-1",
    "TRANS-12",
    "AGENT-6",
    "RPC-7",
  ].sort();
  const actualPartialOrUncovered = uncoveredOrPartial.map((row) => row.id).sort();
  const traceabilityProblems: string[] = [];
  if (traceabilityRows.length !== 153) {
    traceabilityProblems.push(
      `expected 153 frozen rows, parsed ${traceabilityRows.length}`,
    );
  }
  if (actualPartialOrUncovered.join(",") !== expectedPartialOrUncovered.join(",")) {
    traceabilityProblems.push(
      `partial/uncovered rows changed: ${actualPartialOrUncovered.join(", ") || "none"}`,
    );
  }
  const realFailed = assessment.filter((item) => item.realStatus === "failed");
  if (realFailed.length > 0) {
    traceabilityProblems.push(
      `real evidence failed for ${realFailed.map((item) => item.row.id).join(", ")}`,
    );
  }
  entries.push(
    makeEntry({
      id: "TRACEABILITY-REPORT",
      title: "Frozen traceability rows and implementation owners",
      layer: "build",
      mode: "static",
      status: traceabilityProblems.length === 0 ? "PASS" : "FAIL",
      owners: ["A6"],
      requirement: "A6 objective 2 — record every partial/uncovered frozen row",
      ...(traceabilityProblems.length === 0
        ? {
            detail: `${traceabilityRows.length} frozen row(s); ${uncoveredOrPartial.length} partial/uncovered recorded; ${
              assessment.filter((item) => item.realStatus === "verified").length
            } verified by real evidence; 0 failed`,
          }
        : { reason: traceabilityProblems.join("; ") }),
      blocking: traceabilityProblems.length > 0,
      evidence: ["artifacts/verification/traceability.json"],
    }),
  );

  const compositionForManifest =
    realComposition !== null
      ? {
          mode: "real" as const,
          name: realComposition.name,
          source: realCompositionSource,
          referenceFakes: false,
          targetName: realTargetName,
        }
      : {
          mode: "baseline" as const,
          name: baselineComposition.name,
          source: null,
          referenceFakes: true,
          targetName: baselineTarget().name,
        };
  const manifest = createManifest({
    entries,
    workspaceRoot,
    workspaces,
    composition: compositionForManifest,
    run: {
      id: randomUUID(),
      mode: options.mode,
      selectedLayers: [...options.only].sort(),
      gitHead: gitHead(workspaceRoot),
      dirty: gitDirty(workspaceRoot),
    },
  });
  const problems = validateManifest(manifest);
  if (problems.length > 0) {
    process.stderr.write(`manifest validation failed:\n${problems.join("\n")}\n`);
    process.exitCode = 1;
    return;
  }
  const manifestPath = await writeManifest(artifactsDir, manifest);
  await writeSummary(artifactsDir, manifest);

  const summary = summarize(entries);
  const failures = entries.filter((entry) => entry.status === "FAIL");
  const blockingNotRun = entries.filter((entry) => entry.status === "NOT_RUN" && entry.blocking);
  if (options.reporter === "human") {
    const modeLine = (["baseline", "real", "static"] as const)
      .map((mode) => {
        const entriesForMode = entries.filter((entry) => entry.mode === mode);
        if (entriesForMode.length === 0) return null;
        const counts = summarize(entriesForMode);
        return `${mode}: ${counts.pass} pass, ${counts.fail} fail, ${counts.notRun} not-run (${counts.blockingNotRun} blocking), ${counts.notApplicable} n/a`;
      })
      .filter((line): line is string => line !== null)
      .join(" | ");
    process.stdout.write(
      `\nverification: ${summary.pass} pass, ${summary.fail} fail, ${summary.notRun} not-run (${summary.blockingNotRun} blocking), ${summary.notApplicable} not-applicable\n` +
        `modes: ${modeLine}\n` +
        `run: ${manifest.run.id} (${manifest.run.mode}; layers ${manifest.run.selectedLayers.join(",")}; git ${manifest.run.gitHead ?? "unknown"}${manifest.run.dirty ? ", dirty" : ""})\n` +
        `composition: ${compositionForManifest.name} (${compositionForManifest.mode}; target ${compositionForManifest.targetName ?? "n/a"})\n` +
        `manifest: ${manifestPath}\n`,
    );
    if (failures.length > 0) {
      process.stdout.write(`\nfailures:\n${failures.map((entry) => `  ${entry.id} [${entry.owners.join(", ")}] ${entry.reason ?? ""}`).join("\n")}\n`);
    }
    if (blockingNotRun.length > 0) {
      process.stdout.write(`\nblocking not-run:\n${blockingNotRun.map((entry) => `  ${entry.id} [${entry.owners.join(", ")}] ${entry.reason ?? ""}`).join("\n")}\n`);
    }
  } else {
    process.stdout.write(
      `${JSON.stringify({ summary, run: manifest.run, manifest: manifestPath }, null, 2)}\n`,
    );
  }

  if (summary.fail > 0) process.exitCode = 1;
  else if (options.strict && summary.blockingNotRun > 0) process.exitCode = 1;
  else process.exitCode = 0;
}

function notRunCaseEntry(
  testCase: VerificationCase,
  mode: "real",
  reason: string,
  blocking = false,
): VerificationEntry {
  return makeEntry({
    id: `REAL:${testCase.id}`,
    title: testCase.title,
    layer: testCase.layer,
    mode,
    status: "NOT_RUN",
    owners: [...(testCase.owners ?? ownersForInvariants(testCase.invariants ?? []))],
    requirement: testCase.requirement,
    reason,
    blocking: blocking && testCase.blockingNotRun !== false,
    evidence: [testCase.id],
  });
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function gitHead(root: string): string | null {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 15_000,
  });
  return result.status === 0 ? String(result.stdout).trim() : null;
}

function gitDirty(root: string): boolean | null {
  const result = spawnSync("git", ["status", "--porcelain"], {
    cwd: root,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 15_000,
  });
  if (result.status !== 0) return null;
  // The evidence run rewrites artifacts/verification; that is not source dirt.
  // Porcelain lines are "XY <path>" (the path starts at index 3 before trim).
  const lines = String(result.stdout)
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .filter((line) => {
      const pathPart = line.length > 3 ? line.slice(3).trim() : "";
      return !pathPart.startsWith("artifacts/verification/");
    });
  return lines.length > 0;
}

async function writeSummary(directory: string, manifest: ReturnType<typeof createManifest>): Promise<void> {
  const lines = [
    "# Verification run summary",
    "",
    `- Run: ${manifest.run.id} (mode ${manifest.run.mode}; layers ${manifest.run.selectedLayers.join(",")}; git ${manifest.run.gitHead ?? "unknown"}${manifest.run.dirty ? ", dirty" : ""})`,
    `- Generated: ${manifest.generatedAt}`,
    `- Node/npm: ${manifest.toolchain.node} / ${manifest.toolchain.npm}`,
    `- Composition: ${manifest.composition.name} (${manifest.composition.mode}; target ${manifest.composition.targetName ?? "n/a"}; reference fakes: ${String(manifest.composition.referenceFakes)})`,
    `- Result: ${manifest.summary.pass} PASS, ${manifest.summary.fail} FAIL, ${manifest.summary.notRun} NOT_RUN (${manifest.summary.blockingNotRun} blocking), ${manifest.summary.notApplicable} NOT_APPLICABLE`,
    "",
    "| Status | Mode | ID | Owners | Detail |",
    "|---|---|---|---|---|",
    ...manifest.entries.map(
      (entry) =>
        `| ${entry.status} | ${entry.mode} | ${entry.id} | ${entry.owners.join(", ")} | ${escapeCell(entry.reason ?? entry.detail ?? entry.requirement)} |`,
    ),
    "",
  ];
  await writeFile(path.join(directory, "summary.md"), `${lines.join("\n")}\n`, "utf8");
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").slice(0, 300);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exitCode = 1;
});
