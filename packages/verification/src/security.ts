import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { findSecretLikeStrings } from "@novaade/conformance";
import { makeEntry } from "./manifest.js";
import { checkToolchain } from "./toolchain.js";
import type { VerificationEntry } from "./types.js";
import { FROZEN_PACKAGE_NAMES, type WorkspacePackage } from "./workspaces.js";

const SKIP_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  ".tmp",
  ".git",
  "coverage",
  ".gate-data",
  "release",
  "win-unpacked",
  "tmp",
]);

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

function walkFiles(
  root: string,
  accept: (file: string) => boolean,
  depth = 0,
  includeDotfiles = false,
): string[] {
  if (!existsSync(root)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!includeDotfiles && entry.name.startsWith(".") && entry.name !== ".github") continue;
    if (entry.name === ".git") continue;
    const absolute = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRECTORIES.has(entry.name)) continue;
      if (depth >= 8) continue;
      results.push(...walkFiles(absolute, accept, depth + 1, includeDotfiles));
    } else if (entry.isFile() && accept(absolute)) {
      results.push(absolute);
    }
  }
  return results;
}

function relative(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

function isProductionWorkspace(workspace: WorkspacePackage): boolean {
  if (FROZEN_PACKAGE_NAMES.has(workspace.name)) return false;
  if (workspace.name.endsWith("-tests")) return false;
  if (workspace.relativeDir === "tests" || workspace.relativeDir.startsWith("tests/")) return false;
  return true;
}

function productionRoots(workspaceRoot: string, workspaces: readonly WorkspacePackage[]): string[] {
  const roots: string[] = [];
  for (const workspace of workspaces) {
    if (!isProductionWorkspace(workspace)) continue;
    roots.push(workspace.dir);
  }
  for (const directory of ["apps"]) {
    const absolute = path.join(workspaceRoot, directory);
    if (existsSync(absolute)) roots.push(absolute);
  }
  return roots;
}

const NETWORK_IMPORT =
  /(?:from\s*|require\s*\(\s*|import\s*\(\s*)["'](node:)?(https?|net|tls|dgram|dns|undici|axios|node-fetch|got|ws|isomorphic-ws)["']/;
const NETWORK_CALL = /(?:\bfetch\s*\(|\bnew\s+WebSocket\s*\(|\bhttps?\.request\s*\()/;
// Exempt only a full loopback authority (optionally with port/path/end).
const DEFAULT_ENDPOINT =
  /https?:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$))[A-Za-z0-9.-]+/;
const CREDENTIAL_ENV =
  /process\.env(?:\.|\[)(?:"|')?([A-Z0-9_]*(?:API_KEY|_TOKEN|SECRET|PASSWORD|CREDENTIAL)[A-Z0-9_]*)/;
// Assembled from fragments so the scanner does not flag its own rule table.
const FORBIDDEN_REFERENCE = new RegExp(
  [
    "@" + "theia/",
    "polycode" + "-reference",
    "vendor/" + "polycode",
    "shell" + "\\s*:\\s*true",
  ].join("|"),
);

export interface SecurityCheckResult {
  entries: VerificationEntry[];
  findings: Array<{ file: string; line: number; kind: string }>;
}

/**
 * Static security evidence. This is a source-level heuristic (SEC-9) and is
 * labeled as such; it does not prove the absence of dynamic egress.
 */
export function runStaticSecurityChecks(input: {
  workspaceRoot: string;
  workspaces: readonly WorkspacePackage[];
  artifactsDir: string;
}): SecurityCheckResult {
  const entries: VerificationEntry[] = [];
  const findings: SecurityCheckResult["findings"] = [];

  const toolchain = checkToolchain();
  entries.push(
    makeEntry({
      id: "SEC-TOOLCHAIN",
      title: "Exact Node/npm toolchain",
      layer: "toolchain",
      mode: "static",
      status: toolchain.ok ? "PASS" : "FAIL",
      owners: ["A6"],
      requirement: "A6 objective 1 — pin Node 22.24.0 and npm 10.9.9",
      ...(toolchain.ok
        ? { detail: `node ${toolchain.node}, npm ${toolchain.npm}` }
        : { reason: toolchain.problems.join("; ") }),
      blocking: true,
      evidence: ["scripts/toolchain.mjs"],
    }),
  );

  const roots = productionRoots(input.workspaceRoot, input.workspaces);
  const sourceFiles = roots.flatMap((root) =>
    walkFiles(root, (file) => SOURCE_EXTENSIONS.has(path.extname(file))),
  );
  let networkViolations = 0;
  for (const file of sourceFiles) {
    const text = readFileSync(file, "utf8");
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      const kind =
        NETWORK_IMPORT.test(line) || NETWORK_CALL.test(line)
          ? "network-call"
          : DEFAULT_ENDPOINT.test(line)
            ? "default-endpoint"
            : CREDENTIAL_ENV.test(line)
              ? "credential-env"
              : FORBIDDEN_REFERENCE.test(line)
                ? "forbidden-reference-or-shell"
                : null;
      if (kind !== null) {
        networkViolations += 1;
        // Never persist the raw source line: it may contain a credential.
        findings.push({ file: relative(input.workspaceRoot, file), line: index + 1, kind });
      }
    }
  }
  entries.push(
    makeEntry({
      id: "SEC-NETWORK-EGRESS",
      title: "No default network endpoint or implicit credential environment read",
      layer: "security",
      mode: "static",
      status: networkViolations === 0 ? "PASS" : "FAIL",
      owners: ["A6"],
      requirement: "SEC-1, SEC-2, SEC-4, PROV-4 — no default egress",
      ...(networkViolations === 0
        ? {
            detail: `scanned ${sourceFiles.length} source file(s) across ${roots.length} production root(s) [${input.workspaces
              .filter((workspace) => isProductionWorkspace(workspace))
              .map((workspace) => workspace.name)
              .join(", ")}]; no network import, call, endpoint, credential env read, vendor import, or shell invocation`,
          }
        : {
            reason: `${networkViolations} potential default-egress finding(s)`,
            detail: findings.map((finding) => `${finding.file}:${finding.line} ${finding.kind}`).join("\n"),
          }),
      blocking: true,
      evidence: ["A6 static scan (heuristic; SEC-9)"],
    }),
  );

  // Committed fixtures, scripts, and workflow files must not contain secrets.
  const secretRoots = [
    path.join(input.workspaceRoot, "tests"),
    path.join(input.workspaceRoot, "scripts"),
    path.join(input.workspaceRoot, ".github", "workflows"),
    path.join(input.workspaceRoot, "artifacts", "verification"),
  ];
  const secretFiles = secretRoots.flatMap((root) => walkFiles(root, () => true, 0, true));
  const secretFindings: string[] = [];
  for (const file of secretFiles) {
    if (path.basename(file) === "manifest.json") {
      // Generated evidence is still scanned; this branch exists only to make
      // the intent explicit that it is not exempt.
    }
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const finding of findSecretLikeStrings(text)) {
      secretFindings.push(`${relative(input.workspaceRoot, file)} (${finding.kind})`);
    }
  }
  entries.push(
    makeEntry({
      id: "SEC-SECRET-HYGIENE",
      title: "No credential-shaped strings in committed fixtures, scripts, workflows, or evidence",
      layer: "security",
      mode: "static",
      status: secretFindings.length === 0 ? "PASS" : "FAIL",
      owners: ["A6"],
      requirement: "SEC-4 — credentials never enter events, Canon, logs, or snapshots",
      ...(secretFindings.length === 0
        ? { detail: `scanned ${secretFiles.length} file(s)` }
        : { reason: `${secretFindings.length} finding(s)`, detail: secretFindings.join("\n") }),
      blocking: true,
      evidence: ["@novaade/conformance findSecretLikeStrings"],
    }),
  );

  // Prebuilt fallbacks, global loader patches, and fake native binaries are
  // prohibited on the production path (ADR-0002, A6 objective 6).
  const shimRoots = [
    ...input.workspaces
      .filter((workspace) => isProductionWorkspace(workspace))
      .map((workspace) => workspace.dir),
    path.join(input.workspaceRoot, "apps"),
  ];
  const shimFindings: string[] = [];
  // Built from fragments so the scanner does not flag its own marker table.
  const shimStrings = [
    "Module." + "_load",
    "NOVA_GATE_" + "ALLOW_PREBUILT",
    "NOVA_GATE_" + "NATIVE_PREBUILT",
    "prebuilt" + "-fallback",
    "fake" + "-native",
    "drive" + "list",
  ];
  for (const root of shimRoots) {
    for (const file of walkFiles(root, () => true)) {
      const extension = path.extname(file).toLowerCase();
      if ([".node", ".dll", ".exe", ".so", ".dylib"].includes(extension)) {
        shimFindings.push(`${relative(input.workspaceRoot, file)} (binary artifact)`);
        continue;
      }
      if (!SOURCE_EXTENSIONS.has(extension) && extension !== ".json") continue;
      const text = readFileSync(file, "utf8");
      for (const marker of shimStrings) {
        if (text.includes(marker)) {
          shimFindings.push(`${relative(input.workspaceRoot, file)} (${marker})`);
        }
      }
    }
  }
  entries.push(
    makeEntry({
      id: "SEC-NO-SHIMS",
      title: "No global loader patch, fake native binary, or prebuilt fallback on the production path",
      layer: "security",
      mode: "static",
      status: shimFindings.length === 0 ? "PASS" : "FAIL",
      owners: ["A5", "A6"],
      requirement: "ADR-0002 / A6 objective 6 — reject prebuilt fallback, shims, fake native binaries",
      ...(shimFindings.length === 0
        ? { detail: `scanned ${shimRoots.length} root(s)` }
        : { reason: `${shimFindings.length} finding(s)`, detail: shimFindings.join("\n") }),
      blocking: true,
      evidence: ["A6 static scan"],
    }),
  );

  // An optional real-provider smoke is never PASS by configuration alone.
  const requested = process.env["NOVAADE_REAL_PROVIDER_SMOKE"] === "1";
  entries.push(
    makeEntry({
      id: "SEC-REAL-PROVIDER-SMOKE",
      title: "Optional real-provider smoke with externally supplied credentials",
      layer: "security",
      mode: "real",
      status: "NOT_RUN",
      owners: ["A4", "A6"],
      requirement: "A6 objective 5 — real-provider smoke only with explicit credentials; otherwise NOT_RUN",
      reason: requested
        ? "NOVAADE_REAL_PROVIDER_SMOKE=1 is set, but no real provider adapter is exported by the composition module; the request was not executed and is NOT_RUN, never PASS"
        : "no externally supplied real-provider credentials/adapter; deterministic local mock only",
      blocking: false,
      evidence: [],
    }),
  );

  return { entries, findings };
}
