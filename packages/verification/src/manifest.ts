import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { checkToolchain } from "./toolchain.js";
import type {
  ManifestSummary,
  VerificationEntry,
  VerificationManifest,
  VerificationStatus,
} from "./types.js";
import type { WorkspacePackage } from "./workspaces.js";

export const MANIFEST_VERSION = "1.0.0" as const;
export const GENERATOR = "@violette/verification 0.1.0";

export function summarize(entries: readonly VerificationEntry[]): ManifestSummary {
  const summary: ManifestSummary = {
    pass: 0,
    fail: 0,
    notRun: 0,
    notApplicable: 0,
    blockingNotRun: 0,
  };
  for (const entry of entries) {
    switch (entry.status) {
      case "PASS":
        summary.pass += 1;
        break;
      case "FAIL":
        summary.fail += 1;
        break;
      case "NOT_RUN":
        summary.notRun += 1;
        if (entry.blocking) summary.blockingNotRun += 1;
        break;
      case "NOT_APPLICABLE":
        summary.notApplicable += 1;
        break;
      default: {
        const exhaustive: never = entry.status;
        throw new Error(`unknown verification status: ${String(exhaustive)}`);
      }
    }
  }
  return summary;
}

export function createManifest(input: {
  entries: readonly VerificationEntry[];
  workspaceRoot: string;
  workspaces: readonly WorkspacePackage[];
  composition: VerificationManifest["composition"];
  run: VerificationManifest["run"];
  now?: Date;
}): VerificationManifest {
  const check = checkToolchain();
  return {
    manifestVersion: MANIFEST_VERSION,
    generatedAt: (input.now ?? new Date()).toISOString(),
    generator: GENERATOR,
    toolchain: {
      node: check.node,
      npm: check.npm,
      platform: process.platform,
      arch: process.arch,
    },
    workspace: {
      root: input.workspaceRoot,
      packages: input.workspaces.map((workspace) => ({
        name: workspace.name,
        version: workspace.version,
        path: path.relative(input.workspaceRoot, workspace.dir).split(path.sep).join("/"),
      })),
    },
    run: input.run,
    composition: input.composition,
    summary: summarize(input.entries),
    entries: [...input.entries],
  };
}

export function validateManifest(value: unknown): string[] {
  const problems: string[] = [];
  if (typeof value !== "object" || value === null) return ["manifest is not an object"];
  const manifest = value as Partial<VerificationManifest>;
  if (manifest.manifestVersion !== MANIFEST_VERSION) {
    problems.push(`manifestVersion must be ${MANIFEST_VERSION}`);
  }
  if (!Array.isArray(manifest.entries)) {
    problems.push("entries must be an array");
    return problems;
  }
  const ids = new Set<string>();
  const validStatuses = new Set<VerificationStatus>([
    "PASS",
    "FAIL",
    "NOT_RUN",
    "NOT_APPLICABLE",
  ]);
  let statusesValid = true;
  for (const entry of manifest.entries as VerificationEntry[]) {
    if (typeof entry.id !== "string" || entry.id.length === 0) problems.push("entry without id");
    if (ids.has(entry.id)) problems.push(`duplicate entry id: ${entry.id}`);
    ids.add(entry.id);
    if (!validStatuses.has(entry.status)) {
      statusesValid = false;
      problems.push(`invalid status for ${entry.id}`);
    }
    if (entry.status !== "PASS" && entry.reason === null) {
      problems.push(`${entry.id} is ${entry.status} without a reason`);
    }
    if (!Array.isArray(entry.owners) || entry.owners.length === 0) {
      problems.push(`${entry.id} has no implementation owner`);
    }
  }
  if (manifest.run === undefined) problems.push("run metadata is missing");
  else if (typeof manifest.run.id !== "string" || manifest.run.id.length === 0) {
    problems.push("run.id is missing");
  }
  if (manifest.composition === undefined) problems.push("composition metadata is missing");
  if (manifest.summary !== undefined && statusesValid) {
    const actual = summarize(manifest.entries as VerificationEntry[]);
    for (const key of Object.keys(actual) as Array<keyof ManifestSummary>) {
      if (manifest.summary[key] !== actual[key]) {
        problems.push(`summary.${key} is ${String(manifest.summary[key])}, expected ${actual[key]}`);
      }
    }
  }
  return problems;
}

export async function writeManifest(
  directory: string,
  manifest: VerificationManifest,
): Promise<string> {
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, "manifest.json");
  await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return file;
}

export function makeEntry(
  input: Omit<VerificationEntry, "detail" | "reason" | "durationMs" | "evidence"> &
    Partial<Pick<VerificationEntry, "detail" | "reason" | "durationMs" | "evidence">>,
): VerificationEntry {
  return {
    id: input.id,
    title: input.title,
    layer: input.layer,
    mode: input.mode,
    status: input.status,
    owners: [...input.owners],
    requirement: input.requirement,
    detail: input.detail ?? null,
    reason: input.reason ?? null,
    durationMs: input.durationMs ?? null,
    blocking: input.blocking,
    evidence: [...(input.evidence ?? [])],
  };
}
