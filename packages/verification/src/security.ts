import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { findSecretLikeStrings } from "@violette/conformance";
import { makeEntry } from "./manifest.js";
import { checkToolchain } from "./toolchain.js";
import type { VerificationEntry } from "./types.js";
import type { WorkspacePackage } from "./workspaces.js";

/**
 * Static security evidence, split into explicit profiles (SEC-9).
 *
 * The previous single scan treated every workspace plus `apps` as
 * production. That made test fixtures in each package's `test` directory and
 * the out-of-scope A5 Theia shell look like runtime egress. Profiles replace
 * that scope error with named scopes and recorded exclusions; no check is
 * disabled.
 *
 * These are source-level heuristics. They do not prove the packaged artifact
 * clean; `artifact` binds its own result to the packaged executable and
 * `app.asar` hashes.
 */

export type SecurityProfileId =
  | "runtime-production"
  | "command-production"
  | "shell-production"
  | "artifact";

export interface SecurityFinding {
  profile: SecurityProfileId;
  file: string;
  line: number;
  kind: string;
}

export interface SecurityExclusion {
  profile: SecurityProfileId;
  /** Workspace-relative path (directory or file). */
  path: string;
  reason: string;
}

export interface SecurityAllowance {
  profile: SecurityProfileId;
  file: string;
  line: number;
  /** The classification that made this line acceptable. */
  rule: string;
  detail: string;
}

export interface SecurityAutomationSurface {
  /** The normal-build read-only automation adapter marker is present. */
  readOnlyAdapterMarker: boolean;
  /** The E2E-only automation control marker is present. */
  e2eControlMarker: boolean;
  /** The E2E-only fault-control method name is present. */
  e2eFaultMethodMarker: boolean;
}

export const AUTOMATION_READ_ONLY_MARKER = "violette-automation-adapter-readonly";
export const AUTOMATION_E2E_MARKER = "__violetteAutomationE2E";
export const AUTOMATION_CONTROL_METHOD_MARKER = "armNamedFault";
/** Literal method/fault names that exist only in the E2E control template. */
export const AUTOMATION_E2E_ONLY_MARKERS = [
  AUTOMATION_CONTROL_METHOD_MARKER,
  "restartBackend",
  "restartSidecar",
  "sidecar.crash",
] as const;

/**
 * Inspect the automation markers in an app.asar payload. A normal production
 * artifact must carry the read-only automation adapter and must never carry
 * the E2E control surface or control method names; the designated E2E artifact
 * must carry both the shared read-only adapter and the E2E control marker.
 */
export function inspectAutomationArtifactMarkers(
  asarBytes: Buffer,
  variant: "production" | "e2e" | null,
  file: string,
): { surface: SecurityAutomationSurface; findings: SecurityFinding[] } {
  const surface: SecurityAutomationSurface = {
    readOnlyAdapterMarker: asarBytes.includes(Buffer.from(AUTOMATION_READ_ONLY_MARKER, "utf8")),
    e2eControlMarker: asarBytes.includes(Buffer.from(AUTOMATION_E2E_MARKER, "utf8")),
    e2eFaultMethodMarker: asarBytes.includes(
      Buffer.from(AUTOMATION_CONTROL_METHOD_MARKER, "utf8"),
    ),
  };
  const findings: SecurityFinding[] = [];
  if (variant === "production") {
    if (!surface.readOnlyAdapterMarker) {
      findings.push({
        profile: "artifact",
        file,
        line: 0,
        kind: "automation-readonly-surface-missing",
      });
    }
    if (surface.e2eControlMarker) {
      findings.push({
        profile: "artifact",
        file,
        line: 0,
        kind: "automation-e2e-surface-in-normal-package",
      });
    }
    for (const marker of AUTOMATION_E2E_ONLY_MARKERS) {
      if (asarBytes.includes(Buffer.from(marker, "utf8"))) {
        findings.push({
          profile: "artifact",
          file,
          line: 0,
          kind: "automation-control-method-in-normal-package",
        });
      }
    }
  } else if (variant === "e2e") {
    if (!surface.readOnlyAdapterMarker) {
      findings.push({
        profile: "artifact",
        file,
        line: 0,
        kind: "automation-readonly-surface-missing",
      });
    }
    if (!surface.e2eControlMarker) {
      findings.push({
        profile: "artifact",
        file,
        line: 0,
        kind: "automation-e2e-surface-missing",
      });
    }
  }
  return { surface, findings };
}

export interface SecurityArtifactScan {
  id: "artifact";
  status: "PASS" | "FAIL" | "NOT_RUN";
  executable: string | null;
  executableSha256: string | null;
  resourcesRoot: string | null;
  appAsar: { path: string; sha256: string; bytes: number } | null;
  appAsarEntries: number | null;
  /** Manifest variant: production (normal build) or e2e (designated E2E build). */
  variant: "production" | "e2e" | null;
  automationSurface: SecurityAutomationSurface | null;
  manifest: { path: string; sha256: string; bytes: number } | null;
  runtimeFiles: {
    sidecar: { path: string; sha256: string; bytes: number } | null;
    composition: { path: string; sha256: string; bytes: number } | null;
    manifestMatches: boolean;
  } | null;
  productionRuntimeResource: boolean;
  testRuntimeInPackage: boolean;
  findings: SecurityFinding[];
  reason: string | null;
}

export interface SecurityProfileResult {
  id: SecurityProfileId;
  title: string;
  status: "PASS" | "FAIL" | "NOT_RUN";
  /** Workspace-relative roots actually scanned. */
  roots: string[];
  filesScanned: number;
  exclusions: SecurityExclusion[];
  allowances: SecurityAllowance[];
  findings: SecurityFinding[];
  artifact?: SecurityArtifactScan;
  reason?: string;
}

export interface SecurityCheckResult {
  entries: VerificationEntry[];
  profiles: SecurityProfileResult[];
  findings: SecurityFinding[];
}

/** The nine runtime production packages named by the verification objective. */
export const RUNTIME_PRODUCTION_PACKAGES = [
  "@violette/runtime-core",
  "@violette/canon",
  "@violette/compile",
  "@violette/blob-store",
  "@violette/runtime-host",
  "@violette/client-sdk",
  "@violette/execution",
  "@violette/review",
  "@violette/skeleton-composition",
] as const;

const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".yml",
  ".yaml",
]);

/** Generated/build directories. Recorded per profile, never silently skipped. */
const BUILD_DIRECTORIES = new Map<string, string>([
  ["node_modules", "dependency tree; not project source"],
  ["dist", "generated build output"],
  ["dist-e2e", "generated E2E build output"],
  ["lib", "generated build output"],
  ["lib-test", "generated test output"],
  ["build", "generated build output"],
  ["out", "generated build output"],
  ["src-gen", "generated source"],
  ["coverage", "generated coverage output"],
  [".git", "version-control metadata"],
  [".gate-data", "gate scratch data"],
  ["release", "packaging output"],
  ["win-unpacked", "packaging output"],
  ["dist-release", "packaging output"],
  ["dist-release2", "packaging output"],
  ["evidence", "committed packaged-run evidence (images and json)"],
]);

/** Test/fixture directories. Recorded per profile, never silently skipped. */
const TEST_DIRECTORIES = new Map<string, string>([
  ["test", "package test directory; not production source"],
  ["tests", "test directory; not production source"],
  ["fixtures", "test fixture directory"],
  ["__fixtures__", "test fixture directory"],
  ["tmp", "scratch output"],
]);

const NETWORK_IMPORT =
  /(?:from\s*|require\s*\(\s*|import\s*\(\s*)["'](?:node:)?(?:https?|net|tls|dgram|dns|undici|axios|node-fetch|got|ws|isomorphic-ws)["']/;
const NETWORK_CALL = /(?:\bfetch\s*\(|\bnew\s+WebSocket\s*\(|\bhttps?\.request\s*\()/;
// Exempt only a full loopback authority (optionally with port/path/end).
const DEFAULT_ENDPOINT =
  /https?:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$))[A-Za-z0-9.-]+/;
const CREDENTIAL_ENV =
  /process\.env(?:\.|\[)(?:"|')?([A-Z0-9_]*(?:API_KEY|_TOKEN|SECRET|PASSWORD|CREDENTIAL)[A-Z0-9_]*)/;
const CHILD_PROCESS_IMPORT =
  /(?:from\s*|require\s*\(\s*|import\s*\(\s*)["'](?:node:)?child_process["']/;
const SHELL_TRUE = /\bshell\s*:\s*true\b/;
// `(?<!\.)` keeps RegExp.prototype.exec from looking like a process launch.
const PROCESS_LAUNCH =
  /(?<!\.)\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(/;
const DYNAMIC_EVAL = /(?:\beval\s*\(|new\s+Function\s*\()/;
const THEIA_IMPORT = /(?:from\s*|require\s*\(\s*|import\s*\(\s*)["']@theia\//;
const ELECTRON_IMPORT = /(?:from\s*|require\s*\(\s*|import\s*\(\s*)["']electron["']/;
// Assembled from fragments so the scanner does not flag its own rule table.
const POLYCODE = new RegExp(
  ["polycode" + "-reference", "vendor[/\\\\]" + "polycode", "@polycode/"].join("|"),
);
const REFERENCE_IMPORT =
  /(?:from\s*|require\s*\(\s*|import\s*\(\s*)["'][^"']*(?:@violette\/conformance|@violette\/verification|conformance-adversarial|createReferenceComposition)[^"']*["']/;
const SHIM_MARKERS = new RegExp(
  [
    "Module" + "\\." + "_load",
    "VIOLETTE_GATE_" + "ALLOW_PREBUILT",
    "VIOLETTE_GATE_" + "NATIVE_PREBUILT",
    "prebuilt" + "-fallback",
    "fake" + "-native",
  ].join("|"),
);
const NATIVE_ADDON_MARKERS = /(?:\bdrivelist\b|native-keymap|node-pty|keytar|@theia\/ffmpeg)/;
const E2E_CONTROL = /VIOLETTE_(?:TEST_HOOKS|E2E)/;
const RUNTIME_SIDECAR_OVERRIDE = /VIOLETTE_RUNTIME_SIDECAR/;
const TEST_RUNTIME_PATH = /(?:test-runtime[\\/]|violette-test-runtime)/;
const PREBUILT_POLICY = /(?:npmRebuild|nodeGypRebuild|buildDependenciesFromSource)\s*:/;

interface Rule {
  kind: string;
  pattern: RegExp;
  /** Stable rule id used when the shell profile classifies a hit. */
  rule: string;
}

const RUNTIME_RULES: readonly Rule[] = [
  { kind: "undeclared-network", pattern: NETWORK_IMPORT, rule: "no-network-import" },
  { kind: "undeclared-network", pattern: NETWORK_CALL, rule: "no-network-call" },
  { kind: "undeclared-endpoint", pattern: DEFAULT_ENDPOINT, rule: "no-default-endpoint" },
  { kind: "credential-env", pattern: CREDENTIAL_ENV, rule: "no-credential-env" },
  { kind: "child-process-import", pattern: CHILD_PROCESS_IMPORT, rule: "no-process-launch" },
  { kind: "shell-true", pattern: SHELL_TRUE, rule: "no-shell-true" },
  { kind: "process-launch", pattern: PROCESS_LAUNCH, rule: "no-process-launch" },
  { kind: "dynamic-code-eval", pattern: DYNAMIC_EVAL, rule: "no-dynamic-eval" },
  { kind: "theia-import", pattern: THEIA_IMPORT, rule: "no-shell-framework-import" },
  { kind: "vendor-polycode", pattern: POLYCODE, rule: "no-vendor-polycode" },
  { kind: "reference-fake-import", pattern: REFERENCE_IMPORT, rule: "no-reference-fake" },
  { kind: "shim-marker", pattern: SHIM_MARKERS, rule: "no-shim" },
  { kind: "native-addon-marker", pattern: NATIVE_ADDON_MARKERS, rule: "no-native-addon-reference" },
];

const SHELL_RULES: readonly Rule[] = [
  ...RUNTIME_RULES,
  { kind: "electron-import", pattern: ELECTRON_IMPORT, rule: "electron-host" },
  { kind: "e2e-control-surface", pattern: E2E_CONTROL, rule: "e2e-control-surface" },
  { kind: "runtime-sidecar-override", pattern: RUNTIME_SIDECAR_OVERRIDE, rule: "explicit-sidecar-override" },
  { kind: "test-runtime-path", pattern: TEST_RUNTIME_PATH, rule: "no-test-runtime-in-src" },
  { kind: "prebuilt-policy", pattern: PREBUILT_POLICY, rule: "no-prebuilt-policy" },
];

function relative(workspaceRoot: string, file: string): string {
  return path.relative(workspaceRoot, file).split(path.sep).join("/");
}

function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

interface CollectOptions {
  workspaceRoot: string;
  profile: SecurityProfileId;
  roots: readonly string[];
  exclusions: SecurityExclusion[];
  /** Returns a reason when the directory is excluded by a profile rule. */
  extraDirectoryExclusion?: (relativeDir: string, name: string) => string | null;
  accept: (file: string) => boolean;
}

function collectFiles(options: CollectOptions): string[] {
  const files: string[] = [];
  const seenExclusions = new Set(
    options.exclusions.map((entry) => `${entry.profile}:${entry.path}`),
  );
  const exclude = (absolute: string, reason: string): void => {
    const key = `${options.profile}:${relative(options.workspaceRoot, absolute)}`;
    if (seenExclusions.has(key)) return;
    seenExclusions.add(key);
    options.exclusions.push({
      profile: options.profile,
      path: relative(options.workspaceRoot, absolute),
      reason,
    });
  };

  const visit = (directory: string, depth: number): void => {
    if (depth > 12 || !existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        const buildReason = BUILD_DIRECTORIES.get(entry.name);
        if (buildReason !== undefined) {
          exclude(absolute, buildReason);
          continue;
        }
        const testReason = TEST_DIRECTORIES.get(entry.name);
        if (testReason !== undefined) {
          exclude(absolute, testReason);
          continue;
        }
        const extraReason = options.extraDirectoryExclusion?.(
          relative(options.workspaceRoot, absolute),
          entry.name,
        );
        if (extraReason != null) {
          exclude(absolute, extraReason);
          continue;
        }
        visit(absolute, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.includes("reference-characterization")) {
        exclude(
          absolute,
          "reference-characterization file (characterizes the frozen reference; not production source)",
        );
        continue;
      }
      if (entry.name === "package-lock.json" || entry.name === "npm-shrinkwrap.json") {
        exclude(
          absolute,
          "generated dependency lockfile (registry URLs are dependency metadata, not production source)",
        );
        continue;
      }
      if (options.accept(absolute)) files.push(absolute);
    }
  };

  for (const root of options.roots) visit(root, 0);
  return files.sort();
}

interface LineHit {
  line: number;
  kind: string;
  rule: string;
  /** Trimmed source line; used only to recognise declaration comments. */
  text: string;
}

function scanLines(file: string, rules: readonly Rule[]): LineHit[] {
  const text = readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  const hits: LineHit[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    for (const rule of rules) {
      if (rule.pattern.test(line)) {
        hits.push({
          line: index + 1,
          kind: rule.kind,
          rule: rule.rule,
          text: line.trim(),
        });
      }
    }
  }
  return hits;
}

/**
 * A comment cannot patch a loader, spawn a process, or open a socket. Marker
 * words in comments are declarations of absence (for example "no Module._load
 * patch"), not production behavior.
 */
function isDeclarationComment(text: string): boolean {
  return (
    text.startsWith("//") ||
    text.startsWith("*") ||
    text.startsWith("/*") ||
    text.startsWith("#")
  );
}

function runtimeProductionProfile(input: {
  workspaceRoot: string;
  workspaces: readonly WorkspacePackage[];
}): SecurityProfileResult {
  const byName = new Map(input.workspaces.map((workspace) => [workspace.name, workspace]));
  const missing: string[] = [];
  const roots: string[] = [];
  for (const name of RUNTIME_PRODUCTION_PACKAGES) {
    const workspace = byName.get(name);
    if (workspace === undefined) missing.push(name);
    else roots.push(workspace.dir);
  }

  const exclusions: SecurityExclusion[] = [];
  if (missing.length > 0) {
    // A missing runtime package must not silently shrink the scan.
    return {
      id: "runtime-production",
      title: "Runtime production profile",
      status: "FAIL",
      roots: roots.map((root) => relative(input.workspaceRoot, root)),
      filesScanned: 0,
      exclusions,
      allowances: [],
      findings: missing.map((name) => ({
        profile: "runtime-production" as const,
        file: `<workspace:${name}>`,
        line: 0,
        kind: "missing-production-package",
      })),
      reason: `runtime production package(s) not found: ${missing.join(", ")}`,
    };
  }

  const files = collectFiles({
    workspaceRoot: input.workspaceRoot,
    profile: "runtime-production",
    roots,
    exclusions,
    extraDirectoryExclusion: (relativeDir) =>
      relativeDir === "packages/skeleton-composition/src/a6"
        ? "A6 conformance adapter (separate package export; not reachable from the runtime entry)"
        : null,
    accept: (file) => {
      const extension = path.extname(file).toLowerCase();
      return (
        SOURCE_EXTENSIONS.has(extension) ||
        [".node", ".dll", ".exe", ".so", ".dylib"].includes(extension)
      );
    },
  });

  const findings: SecurityFinding[] = [];
  const allowances: SecurityAllowance[] = [];
  for (const file of files) {
    const extension = path.extname(file).toLowerCase();
    // A binary in a runtime production package is never produced by this repo;
    // every native module is rebuilt by the shell packaging path.
    if ([".node", ".dll", ".exe", ".so", ".dylib"].includes(extension)) {
      findings.push({
        profile: "runtime-production",
        file: relative(input.workspaceRoot, file),
        line: 0,
        kind: "checked-in-binary",
      });
      continue;
    }
    const rel = relative(input.workspaceRoot, file);
    // Package build scripts are tooling, not runtime source: they invoke the
    // local compiler/bundler and are never packaged. They are still scanned and
    // each process launch is recorded as a classified allowance.
    const isBuildScript = /(?:^|\/)(?:build\.mjs|scripts\/[^/]+\.mjs)$/.test(rel);
    const isKeytarSecretBoundary =
      rel === "packages/skeleton-composition/src/secret-boundary.ts";
    for (const hit of scanLines(file, RUNTIME_RULES)) {
      if (isDeclarationComment(hit.text)) {
        allowances.push({
          profile: "runtime-production",
          file: rel,
          line: hit.line,
          rule: "declaration-comment",
          detail: "comment declares the prohibited mechanism absent; comments never execute",
        });
        continue;
      }
      if (isKeytarSecretBoundary && hit.kind === "native-addon-marker") {
        allowances.push({
          profile: "runtime-production",
          file: rel,
          line: hit.line,
          rule: "os-keychain-boundary",
          detail:
            "application-composition KeytarSecretBoundary resolves an explicit SecretRef inside the sidecar; keytar is loaded lazily from the packaged app resources and is never read from env/argv; no network or process launch",
        });
        continue;
      }
      if (
        isBuildScript &&
        (hit.kind === "child-process-import" || hit.kind === "process-launch")
      ) {
        allowances.push({
          profile: "runtime-production",
          file: rel,
          line: hit.line,
          rule: "build-tooling-process-launch",
          detail:
            "package build script invokes the local compiler/bundler; not part of the packaged runtime",
        });
        continue;
      }
      findings.push({
        profile: "runtime-production",
        file: rel,
        line: hit.line,
        kind: hit.kind,
      });
    }
  }

  return {
    id: "runtime-production",
    title: "Runtime production profile (nine runtime packages)",
    status: findings.length === 0 ? "PASS" : "FAIL",
    roots: roots.map((root) => relative(input.workspaceRoot, root)),
    filesScanned: files.length,
    exclusions,
    allowances,
    findings,
  };
}

function commandProductionProfile(input: {
  workspaceRoot: string;
  workspaces: readonly WorkspacePackage[];
}): SecurityProfileResult {
  const byName = new Map(input.workspaces.map((workspace) => [workspace.name, workspace]));
  const workspace = byName.get("@violette/command-exec");
  const exclusions: SecurityExclusion[] = [];
  if (workspace === undefined) {
    return {
      id: "command-production",
      title: "Command executor production profile (@violette/command-exec)",
      status: "NOT_RUN",
      roots: [],
      filesScanned: 0,
      exclusions,
      allowances: [],
      findings: [],
      reason: "packages/command-exec workspace is not present in this workspace",
    };
  }
  const roots = [workspace.dir];
  const files = collectFiles({
    workspaceRoot: input.workspaceRoot,
    profile: "command-production",
    roots,
    exclusions,
    accept: (file) => {
      const extension = path.extname(file).toLowerCase();
      return (
        SOURCE_EXTENSIONS.has(extension) ||
        [".node", ".dll", ".exe", ".so", ".dylib"].includes(extension)
      );
    },
  });
  const findings: SecurityFinding[] = [];
  const allowances: SecurityAllowance[] = [];
  for (const file of files) {
    const extension = path.extname(file).toLowerCase();
    const rel = relative(input.workspaceRoot, file);
    if ([".node", ".dll", ".exe", ".so", ".dylib"].includes(extension)) {
      findings.push({
        profile: "command-production",
        file: rel,
        line: 0,
        kind: "checked-in-binary",
      });
      continue;
    }
    const text = readFileSync(file, "utf8");
    // Only the fixed-shell executor module and the fixed taskkill utility
    // launch are intentional; both pin shell: false in the same file. A
    // shell:true anywhere is never classified and remains a finding.
    const fixedShellSource =
      rel.startsWith("packages/command-exec/src/") && /\bshell\s*:\s*false\b/.test(text);
    for (const hit of scanLines(file, RUNTIME_RULES)) {
      if (isDeclarationComment(hit.text)) {
        allowances.push({
          profile: "command-production",
          file: rel,
          line: hit.line,
          rule: "declaration-comment",
          detail: "comment declares the prohibited mechanism absent; comments never execute",
        });
        continue;
      }
      if (rel.endsWith("/package.json") && hit.kind === "process-launch") {
        allowances.push({
          profile: "command-production",
          file: rel,
          line: hit.line,
          rule: "package-metadata-description",
          detail:
            "package.json description mentions the fixed shell invocation; manifest metadata is never executed",
        });
        continue;
      }
      if (
        fixedShellSource &&
        (hit.kind === "child-process-import" || hit.kind === "process-launch")
      ) {
        allowances.push({
          profile: "command-production",
          file: rel,
          line: hit.line,
          rule: "fixed-shell-command-executor",
          detail:
            "intentional fixed-shell/taskkill process launch in @violette/command-exec; the file pins shell: false and no shell:true path exists",
        });
        continue;
      }
      findings.push({
        profile: "command-production",
        file: rel,
        line: hit.line,
        kind: hit.kind,
      });
    }
  }
  if (files.length === 0) {
    findings.push({
      profile: "command-production",
      file: relative(input.workspaceRoot, workspace.dir),
      line: 0,
      kind: "empty-command-production-scan",
    });
  }
  return {
    id: "command-production",
    title: "Command executor production profile (@violette/command-exec)",
    status: findings.length === 0 ? "PASS" : "FAIL",
    roots: roots.map((root) => relative(input.workspaceRoot, root)),
    filesScanned: files.length,
    exclusions,
    allowances,
    findings,
  };
}

function shellProductionProfile(input: {
  workspaceRoot: string;
  workspaces: readonly WorkspacePackage[];
}): SecurityProfileResult {
  const shellRoot = path.join(input.workspaceRoot, "apps", "ade");
  const roots = [shellRoot];
  const exclusions: SecurityExclusion[] = [];
  if (!existsSync(shellRoot)) {
    return {
      id: "shell-production",
      title: "Shell production profile (apps/ade)",
      status: "NOT_RUN",
      roots: [],
      filesScanned: 0,
      exclusions,
      allowances: [],
      findings: [],
      reason: "apps/ade is not present in this workspace",
    };
  }

  const files = collectFiles({
    workspaceRoot: input.workspaceRoot,
    profile: "shell-production",
    roots,
    exclusions,
    accept: (file) => SOURCE_EXTENSIONS.has(path.extname(file)),
  });

  const findings: SecurityFinding[] = [];
  const allowances: SecurityAllowance[] = [];
  for (const file of files) {
    const rel = relative(input.workspaceRoot, file);
    const text = readFileSync(file, "utf8");
    const hasShellFalse = /\bshell\s*:\s*false\b/.test(text);
    const inShellSource = rel.startsWith("apps/ade/packages/ade-shell/src/");
    const isPackagedSmoke = rel === "apps/ade/scripts/packaged-smoke.mjs";
    const isElectronBuilder = rel === "apps/ade/electron-builder.yml";
    const isPrepareNative = rel === "apps/ade/scripts/prepare-native.mjs";
    const isGateGuard = rel === "apps/ade/scripts/verify-no-gate-hacks.mjs";
    const isPackageMetrics = rel === "apps/ade/scripts/package-metrics.mjs";
    const isAppManifest = rel === "apps/ade/package.json";
    const isElectronMain = rel.startsWith("apps/ade/packages/ade-shell/src/electron-main/");
    const isBuildTooling = rel.startsWith("apps/ade/scripts/");
    const isProviderCredentialService =
      rel === "apps/ade/packages/ade-shell/src/node/provider/provider-service.ts";
    // Theia regenerates these bundler configs on every build; they are build
    // tooling, not packaged application runtime (`files` excludes them).
    const isGeneratedTheiaBuildConfig =
      rel.startsWith("apps/ade/gen-esbuild.") || rel === "apps/ade/esbuild.mjs";
    // ADR-0005 browser preview: loopback-only default URLs, external-https
    // exact-origin policy text and display placeholders are policy/display
    // strings, not network egress. Preview pages load only through Electron
    // WebContentsViews governed by PreviewUrlPolicy.
    const isPreviewSource =
      rel.startsWith("apps/ade/packages/ade-shell/src/browser/preview/") ||
      rel.startsWith("apps/ade/packages/ade-shell/src/electron-main/preview/") ||
      rel.startsWith("apps/ade/packages/ade-shell/src/common/preview");

    for (const hit of scanLines(file, SHELL_RULES)) {
      const classify = (): { rule: string; detail: string } | null => {
        if (isPackagedSmoke && hit.kind !== "test-runtime-path") {
          return {
            rule: "e2e-harness",
            detail:
              "packaged E2E driver; explicit E2E-only switches; the normal production package has no E2E surface",
          };
        }
        if (isDeclarationComment(hit.text)) {
          return {
            rule: "declaration-comment",
            detail: "comment declares the prohibited mechanism absent; comments never execute",
          };
        }
        if (isGateGuard && (hit.kind === "shim-marker" || hit.kind === "native-addon-marker")) {
          return {
            rule: "gate-guard-marker-table",
            detail:
              "the guard script contains the marker strings it rejects; it is never packaged or executed by the app",
          };
        }
        switch (hit.kind) {
          case "theia-import":
            return {
              rule: "theia-framework",
              detail: "Theia backend/renderer framework import (shell host)",
            };
          case "electron-import":
            return { rule: "electron-host", detail: "Electron main-process host import" };
          case "e2e-control-surface":
            return {
              rule: "e2e-control-surface",
              detail:
                "E2E-only switch; the normal production package has no E2E control surface (see artifact profile)",
            };
          case "runtime-sidecar-override":
            return {
              rule: "explicit-sidecar-override",
              detail:
                "absolute-only explicit sidecar override; no default endpoint and no bundled fallback",
            };
          case "native-addon-marker":
            if (isProviderCredentialService) {
              return {
                rule: "os-keychain-credential-service",
                detail:
                  "backend credential service stores provider secrets only through the existing keytar OS-keychain dependency; no secret is persisted, logged, or returned to the renderer",
              };
            }
            if (
              isElectronBuilder ||
              isPrepareNative ||
              isPackageMetrics ||
              isAppManifest ||
              isGeneratedTheiaBuildConfig
            ) {
              return {
                rule: "native-addon-declaration",
                detail:
                  "declared Theia native dependency; rebuilt from source via node-gyp (no shim/prebuilt fallback)",
              };
            }
            return null;
          case "prebuilt-policy":
            if (isElectronBuilder) {
              return {
                rule: "no-prebuilt-policy",
                detail:
                  "explicit no-rebuild/no-prebuilt packaging policy; native modules are prepared before packaging",
              };
            }
            return null;
          case "process-launch":
          case "child-process-import":
            if (isPrepareNative) {
              return {
                rule: "explicit-process-launch",
                detail: "standard node-gyp/npm rebuild invocation with shell: false",
              };
            }
            if (isElectronMain) {
              return {
                rule: "explicit-process-launch",
                detail:
                  "fixed taskkill argv for Windows backend tree shutdown; no shell and no user-controlled command",
              };
            }
            if (isBuildTooling || isGeneratedTheiaBuildConfig) {
              return {
                rule: "explicit-process-launch",
                detail: "build/prerequisite tooling; not part of the packaged application runtime",
              };
            }
            if (hasShellFalse) {
              return {
                rule: "explicit-process-launch",
                detail: "explicit process launch; the same file pins shell: false",
              };
            }
            return null;
          case "undeclared-endpoint":
            if (isPrepareNative) {
              return {
                rule: "native-toolchain-download",
                detail:
                  "explicit Electron headers URL used by the standard native rebuild; build time, not runtime egress",
              };
            }
            if (isPreviewSource) {
              return {
                rule: "preview-navigation-policy",
                detail:
                  "ADR-0005 preview navigation policy: exact loopback http(s) is the only default; external https requires an exact-origin per-task opt-in; literals are policy matchers, display examples, or sanitized error text and are never a default egress endpoint",
              };
            }
            return null;
          case "test-runtime-path":
            // The old test runtime was deleted; no path reference is allowed.
            return null;
          default:
            return null;
        }
      };
      const allowed = classify();
      if (allowed !== null) {
        allowances.push({
          profile: "shell-production",
          file: rel,
          line: hit.line,
          rule: allowed.rule,
          detail: allowed.detail,
        });
      } else {
        findings.push({
          profile: "shell-production",
          file: rel,
          line: hit.line,
          kind: hit.kind,
        });
      }
    }
  }

  return {
    id: "shell-production",
    title: "Shell production profile (apps/ade: Theia/Electron, runtime, E2E surfaces)",
    status: findings.length === 0 ? "PASS" : "FAIL",
    roots: roots.map((root) => relative(input.workspaceRoot, root)),
    filesScanned: files.length,
    exclusions,
    allowances,
    findings,
  };
}

/** Read the file list from an asar header without extracting payloads. */
function readAsarEntries(file: string): string[] | null {
  const buffer = readFileSync(file);
  if (buffer.length < 16 || buffer.readUInt32LE(0) !== 4) return null;
  // Pickle: uint32 header size at 4, then payload starting at 8 with the
  // uint32 JSON length followed by the JSON string.
  for (const jsonOffset of [12, 8, 16]) {
    if (jsonOffset + 4 > buffer.length) continue;
    const jsonSize = buffer.readUInt32LE(jsonOffset - 4);
    if (jsonSize <= 2 || jsonOffset + jsonSize > buffer.length) continue;
    try {
      const header = JSON.parse(
        buffer.subarray(jsonOffset, jsonOffset + jsonSize).toString("utf8"),
      ) as { files?: Record<string, unknown> };
      const entries: string[] = [];
      const walk = (node: Record<string, unknown>, prefix: string): void => {
        const children = node["files"];
        if (typeof children !== "object" || children === null) return;
        for (const [name, child] of Object.entries(children as Record<string, unknown>)) {
          const childPath = prefix.length === 0 ? name : `${prefix}/${name}`;
          const childRecord =
            typeof child === "object" && child !== null
              ? (child as Record<string, unknown>)
              : null;
          const childFiles = childRecord?.["files"];
          if (typeof childFiles === "object" && childFiles !== null) {
            walk(childRecord as Record<string, unknown>, childPath);
          } else {
            entries.push(childPath);
          }
        }
      };
      walk(header as Record<string, unknown>, "");
      return entries.sort();
    } catch {
      continue;
    }
  }
  return null;
}

interface FoundArtifact {
  executable: string;
  resources: string;
}

function findWinUnpackedExecutables(directory: string, depth: number): string[] {
  if (depth > 5 || !existsSync(directory)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", "resources", "locales", "swiftshader"].includes(entry.name)) continue;
      results.push(...findWinUnpackedExecutables(absolute, depth + 1));
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".exe")) continue;
    if (/^(uninstall|unins|elevate|crashpad)/i.test(entry.name)) continue;
    // Only executables beside a resources/ directory are packaged app roots.
    if (existsSync(path.join(path.dirname(absolute), "resources"))) results.push(absolute);
  }
  return results;
}

function findPackagedArtifact(workspaceRoot: string): {
  artifact: FoundArtifact | null;
  reason: string;
} {
  if (process.platform !== "win32") {
    return { artifact: null, reason: `artifact scan is not applicable on ${process.platform}` };
  }
  const declared = process.env["VIOLETTE_PACKAGED_APP"];
  const candidates: string[] = [];
  if (declared !== undefined && declared.length > 0) {
    const resolved = path.isAbsolute(declared) ? declared : path.resolve(workspaceRoot, declared);
    if (!existsSync(resolved)) {
      return { artifact: null, reason: `VIOLETTE_PACKAGED_APP does not exist: ${resolved}` };
    }
    candidates.push(resolved);
  } else {
    const appsRoot = path.join(workspaceRoot, "apps");
    if (existsSync(appsRoot)) {
      for (const entry of readdirSync(appsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        candidates.push(...findWinUnpackedExecutables(path.join(appsRoot, entry.name), 0));
      }
    }
  }
  const unique = [...new Set(candidates)];
  if (unique.length === 0) {
    return {
      artifact: null,
      reason:
        "no packaged Windows artifact found; a source-only scan does not prove the packaged artifact clean",
    };
  }
  if (unique.length > 1) {
    return {
      artifact: null,
      reason: `${unique.length} packaged executables found; set VIOLETTE_PACKAGED_APP to scan one`,
    };
  }
  const executable = unique[0] as string;
  return {
    artifact: { executable, resources: path.join(path.dirname(executable), "resources") },
    reason: "found",
  };
}

function artifactProfile(input: { workspaceRoot: string }): SecurityProfileResult {
  const found = findPackagedArtifact(input.workspaceRoot);
  const empty: SecurityArtifactScan = {
    id: "artifact",
    status: "NOT_RUN",
    executable: found.artifact?.executable ?? null,
    executableSha256: null,
    resourcesRoot: found.artifact?.resources ?? null,
    appAsar: null,
    appAsarEntries: null,
    variant: null,
    automationSurface: null,
    manifest: null,
    runtimeFiles: null,
    productionRuntimeResource: false,
    testRuntimeInPackage: false,
    findings: [],
    reason: found.reason,
  };
  if (found.artifact === null) {
    return {
      id: "artifact",
      title: "Packaged artifact profile",
      status: "NOT_RUN",
      roots: [],
      filesScanned: 0,
      exclusions: [],
      allowances: [],
      findings: [],
      artifact: empty,
      reason: found.reason,
    };
  }

  const findings: SecurityFinding[] = [];
  const rel = (file: string): string => relative(input.workspaceRoot, file);
  const { executable, resources } = found.artifact;
  const installRoot = path.dirname(executable);
  const executableSha256 = sha256File(executable);
  const testRuntimeMarkers = new Set<string>();
  const runtimeRoot = path.join(resources, "runtime");
  const expectedSidecar = path.join(runtimeRoot, "runtime-host", "dist", "bin", "sidecar.js");
  const expectedComposition = path.join(runtimeRoot, "skeleton-composition", "dist", "index.js");
  const expectedManifest = path.join(runtimeRoot, "manifest.json");
  const fileScan = (file: string): { path: string; sha256: string; bytes: number } | null =>
    existsSync(file)
      ? { path: rel(file), sha256: sha256File(file), bytes: statSync(file).size }
      : null;

  const scanResourceTree = (directory: string, depth: number): void => {
    if (depth > 6 || !existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const name = entry.name.toLowerCase();
      if (name.includes("test-runtime") || name === "test-resources") {
        testRuntimeMarkers.add(rel(absolute));
        findings.push({
          profile: "artifact",
          file: rel(absolute),
          line: 0,
          kind: "test-runtime-in-production-package",
        });
      }
      if (entry.isDirectory()) scanResourceTree(absolute, depth + 1);
    }
  };
  scanResourceTree(resources, 0);

  const sidecarScan = fileScan(expectedSidecar);
  const compositionScan = fileScan(expectedComposition);
  const manifestScan = fileScan(expectedManifest);
  if (sidecarScan === null) {
    findings.push({
      profile: "artifact",
      file: rel(expectedSidecar),
      line: 0,
      kind: "missing-runtime-resource",
    });
  }
  if (compositionScan === null) {
    findings.push({
      profile: "artifact",
      file: rel(expectedComposition),
      line: 0,
      kind: "missing-runtime-resource",
    });
  }
  if (manifestScan === null) {
    findings.push({
      profile: "artifact",
      file: rel(expectedManifest),
      line: 0,
      kind: "missing-runtime-resource",
    });
  }

  let variant: "production" | "e2e" | null = null;
  let manifestMatches = false;
  if (manifestScan !== null) {
    let parsed: Record<string, unknown> | null = null;
    try {
      const value: unknown = JSON.parse(readFileSync(expectedManifest, "utf8"));
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      findings.push({
        profile: "artifact",
        file: rel(expectedManifest),
        line: 0,
        kind: "runtime-manifest-invalid",
      });
    } else {
      const declaredVariant = parsed["variant"];
      if (declaredVariant === "production" || declaredVariant === "e2e") {
        variant = declaredVariant;
      } else {
        findings.push({
          profile: "artifact",
          file: rel(expectedManifest),
          line: 0,
          kind: "runtime-manifest-invalid",
        });
      }
      const record = (name: string): Record<string, unknown> | null => {
        const value = parsed?.[name];
        return typeof value === "object" && value !== null && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : null;
      };
      const sidecarClaim = record("sidecar");
      const compositionClaim = record("composition");
      const samePath = (left: string, right: string): boolean => {
        const a = path.resolve(left);
        const b = path.resolve(right);
        return process.platform === "win32"
          ? a.toLowerCase() === b.toLowerCase()
          : a === b;
      };
      const claimMatches = (
        claim: Record<string, unknown> | null,
        actual: { sha256: string; bytes: number } | null,
        expectedPath: string,
      ): boolean => {
        if (claim === null || actual === null) return false;
        const claimedPath = claim["path"];
        if (typeof claimedPath !== "string" || claimedPath.length === 0) return false;
        if (!samePath(path.resolve(installRoot, claimedPath), expectedPath)) return false;
        if (claim["sha256"] !== actual.sha256) return false;
        return claim["bytes"] === actual.bytes;
      };
      manifestMatches =
        claimMatches(sidecarClaim, sidecarScan, expectedSidecar) &&
        claimMatches(compositionClaim, compositionScan, expectedComposition);
      if (!manifestMatches) {
        findings.push({
          profile: "artifact",
          file: rel(expectedManifest),
          line: 0,
          kind: "runtime-manifest-mismatch",
        });
      }
    }
  }

  const productionRuntimeResource =
    sidecarScan !== null && compositionScan !== null && manifestMatches;

  if (variant === "production" && compositionScan !== null) {
    const compositionText = readFileSync(expectedComposition, "utf8");
    if (/violette-e2e-local|DeterministicLocalProvider/.test(compositionText)) {
      findings.push({
        profile: "artifact",
        file: rel(expectedComposition),
        line: 0,
        kind: "e2e-provider-in-normal-composition",
      });
    }
  }

  const asarPath = path.join(resources, "app.asar");
  let appAsar: SecurityArtifactScan["appAsar"] = null;
  let appAsarEntries: number | null = null;
  let automationSurface: SecurityAutomationSurface | null = null;
  let asarReason: string | null = null;
  if (existsSync(asarPath)) {
    const bytes = statSync(asarPath).size;
    appAsar = { path: rel(asarPath), sha256: sha256File(asarPath), bytes };
    const entries = readAsarEntries(asarPath);
    if (entries === null) {
      asarReason =
        "app.asar header could not be parsed; its contents were not inspected and the artifact is not claimed clean";
    } else {
      appAsarEntries = entries.length;
      for (const entry of entries) {
        if (/(?:^|\/)(?:test-resources|test-runtime|violette-test-runtime)(?:\/|$)/i.test(entry)) {
          findings.push({
            profile: "artifact",
            file: `${appAsar.path}:${entry}`,
            line: 0,
            kind: "test-runtime-in-app-asar",
          });
        }
        if (/(?:vendor\/polycode|polycode-reference|fake-native|drivelist-shim)/i.test(entry)) {
          findings.push({
            profile: "artifact",
            file: `${appAsar.path}:${entry}`,
            line: 0,
            kind: "forbidden-artifact-entry",
          });
        }
      }
    }
    const asarBytes = readFileSync(asarPath);
    const forbiddenMarkers: Array<{ needle: string; kind: string }> = [
      { needle: "in-process-real-composition", kind: "in-process-model-loop-in-package" },
      { needle: "runPackagedModelLoop", kind: "in-process-model-loop-in-package" },
    ];
    if (variant !== "e2e") {
      forbiddenMarkers.push({
        needle: "__violetteE2E",
        kind: "e2e-control-surface-in-normal-package",
      });
    }
    for (const marker of forbiddenMarkers) {
      if (asarBytes.includes(Buffer.from(marker.needle, "utf8"))) {
        findings.push({
          profile: "artifact",
          file: appAsar.path,
          line: 0,
          kind: marker.kind,
        });
      }
    }
    const automation = inspectAutomationArtifactMarkers(
      asarBytes,
      variant,
      appAsar.path,
    );
    automationSurface = automation.surface;
    findings.push(...automation.findings);
  }

  let status: SecurityArtifactScan["status"];
  let reason: string | null = null;
  if (findings.length > 0) {
    status = "FAIL";
    reason = `${findings.length} packaged-artifact finding(s)`;
  } else if (asarReason !== null) {
    status = "NOT_RUN";
    reason = asarReason;
  } else {
    status = "PASS";
    reason = null;
  }

  const artifact: SecurityArtifactScan = {
    id: "artifact",
    status,
    executable: rel(executable),
    executableSha256,
    resourcesRoot: rel(resources),
    appAsar,
    appAsarEntries,
    variant,
    automationSurface,
    manifest: manifestScan,
    runtimeFiles: {
      sidecar: sidecarScan,
      composition: compositionScan,
      manifestMatches,
    },
    productionRuntimeResource,
    testRuntimeInPackage: testRuntimeMarkers.size > 0,
    findings,
    reason,
  };
  return {
    id: "artifact",
    title: "Packaged artifact profile (resources, app.asar, bound to artifact hash)",
    status,
    roots: [rel(resources)],
    filesScanned: (appAsarEntries ?? 0) + (sidecarScan === null ? 0 : 1) + (compositionScan === null ? 0 : 1),
    exclusions: [],
    allowances: [],
    findings,
    artifact,
    ...(reason === null ? {} : { reason }),
  };
}

function findingDetail(findings: readonly SecurityFinding[]): string | null {
  if (findings.length === 0) return null;
  return findings
    .map((finding) =>
      finding.line > 0
        ? `${finding.file}:${finding.line} ${finding.kind}`
        : `${finding.file} ${finding.kind}`,
    )
    .join("\n");
}

function runtimeEntry(result: SecurityProfileResult): VerificationEntry {
  const detail =
    result.status === "PASS"
      ? `scanned ${result.filesScanned} file(s) in ${result.roots.length} production package(s) [${result.roots
          .map((root) => root.split("/").pop() ?? root)
          .join(", ")}]; ${result.exclusions.length} documented exclusion(s); 0 findings`
      : findingDetail(result.findings);
  const reason =
    result.reason ??
    (result.status === "FAIL" ? `${result.findings.length} finding(s)` : undefined);
  return makeEntry({
    id: "SEC-PROFILE:runtime-production",
    title: result.title,
    layer: "security",
    mode: "static",
    status: result.status,
    owners: ["A6"],
    requirement:
      "SEC-1, SEC-2, SEC-4, PROV-4 — no undeclared endpoint, credential env, shell launch, vendor import, shim, or reference fake in runtime production",
    ...(detail === null ? {} : { detail }),
    ...(reason === undefined ? {} : { reason }),
    blocking: true,
    evidence: [
      "packages/verification/src/security.ts",
      "artifacts/verification/security.json",
    ],
  });
}

function commandEntry(result: SecurityProfileResult): VerificationEntry {
  const detail =
    result.status === "PASS"
      ? `scanned ${result.filesScanned} file(s) under packages/command-exec; ${result.allowances.length} classified fixed-shell allowance(s) by explicit rule; ${result.exclusions.length} documented exclusion(s); 0 findings`
      : findingDetail(result.findings);
  const reason =
    result.reason ??
    (result.status === "FAIL" ? `${result.findings.length} finding(s)` : undefined);
  return makeEntry({
    id: "SEC-PROFILE:command-production",
    title: result.title,
    layer: "security",
    mode: "static",
    status: result.status,
    owners: ["A6"],
    requirement:
      "SEC-1, SEC-2, SEC-11 — statically scan packages/command-exec; only the fixed shell/taskkill spawn with shell:false is classified, and shell:true, network, credential-env, eval or vendor imports remain findings",
    ...(detail === null ? {} : { detail }),
    ...(reason === undefined ? {} : { reason }),
    blocking: true,
    evidence: [
      "packages/verification/src/security.ts",
      "artifacts/verification/security.json",
    ],
  });
}

function shellEntry(result: SecurityProfileResult): VerificationEntry {
  const detail =
    result.status === "PASS"
      ? `scanned ${result.filesScanned} file(s) under apps/ade; ${result.allowances.length} classified allowance(s) by explicit rule; ${result.exclusions.length} documented exclusion(s); 0 findings`
      : findingDetail(result.findings);
  const reason =
    result.reason ??
    (result.status === "FAIL" ? `${result.findings.length} finding(s)` : undefined);
  return makeEntry({
    id: "SEC-PROFILE:shell-production",
    title: result.title,
    layer: "security",
    mode: "static",
    status: result.status,
    owners: ["A5", "A6"],
    requirement:
      "SEC-1/SEC-2 — classify Theia/loopback, explicit provider networking, renderer access, runtime resources, E2E-only surfaces, and native addon provenance without a blanket allowlist",
    ...(detail === null ? {} : { detail }),
    ...(reason === undefined ? {} : { reason }),
    blocking: result.status !== "NOT_RUN",
    evidence: [
      "packages/verification/src/security.ts",
      "artifacts/verification/security.json",
    ],
  });
}

function artifactEntry(result: SecurityProfileResult, required: boolean): VerificationEntry {
  const artifact = result.artifact;
  const binding =
    artifact?.executableSha256 == null
      ? ""
      : `; executable sha256 ${artifact.executableSha256}${
          artifact.appAsar === null ? "" : `; app.asar sha256 ${artifact.appAsar.sha256}`
        }; variant ${artifact?.variant ?? "unknown"}; manifest sha256 ${artifact?.manifest?.sha256 ?? "missing"}; sidecar sha256 ${artifact?.runtimeFiles?.sidecar?.sha256 ?? "missing"}; composition sha256 ${artifact?.runtimeFiles?.composition?.sha256 ?? "missing"}`;
  const detail =
    result.status === "PASS"
      ? `executable ${artifact?.executable ?? "unknown"}${binding}; ${artifact?.appAsarEntries ?? 0} asar entr(ies); staged runtime files present and manifest hash-bound; no test runtime; no in-process model loop`
      : findingDetail(result.findings);
  return makeEntry({
    id: "SEC-PROFILE:artifact",
    title: result.title,
    layer: "security",
    mode: "static",
    status: result.status,
    owners: ["A5", "A6"],
    requirement:
      "A6 objective 6 / SEC-8 — inspect the packaged artifact, hash-bind the actual staged runtime files, and reject the old test runtime or in-process model loop in the normal production package",
    ...(detail === null ? {} : { detail }),
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    blocking: required || result.status === "FAIL",
    evidence: ["artifacts/verification/security.json"],
  });
}

export function runStaticSecurityChecks(input: {
  workspaceRoot: string;
  workspaces: readonly WorkspacePackage[];
  artifactsDir: string;
}): SecurityCheckResult {
  const entries: VerificationEntry[] = [];
  const profiles: SecurityProfileResult[] = [];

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

  const runtime = runtimeProductionProfile({
    workspaceRoot: input.workspaceRoot,
    workspaces: input.workspaces,
  });
  profiles.push(runtime);
  entries.push(runtimeEntry(runtime));

  const command = commandProductionProfile({
    workspaceRoot: input.workspaceRoot,
    workspaces: input.workspaces,
  });
  profiles.push(command);
  entries.push(commandEntry(command));

  const shell = shellProductionProfile({
    workspaceRoot: input.workspaceRoot,
    workspaces: input.workspaces,
  });
  profiles.push(shell);
  entries.push(shellEntry(shell));

  const artifact = artifactProfile({ workspaceRoot: input.workspaceRoot });
  profiles.push(artifact);
  entries.push(
    artifactEntry(artifact, process.env["VIOLETTE_REQUIRE_ARTIFACT_SCAN"] === "1"),
  );

  // Committed fixtures, scripts, and workflow files must not contain secrets.
  const secretRoots = [
    path.join(input.workspaceRoot, "tests"),
    path.join(input.workspaceRoot, "scripts"),
    path.join(input.workspaceRoot, ".github", "workflows"),
    path.join(input.workspaceRoot, "artifacts", "verification"),
  ];
  const secretFiles = secretRoots.flatMap((root) =>
    walkAllFiles(root, new Set(["node_modules", "dist", "host-build", ".git", "tmp"])),
  );
  const secretFindings: string[] = [];
  for (const file of secretFiles) {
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
      evidence: ["@violette/conformance findSecretLikeStrings"],
    }),
  );

  // An optional real-provider smoke is never PASS by configuration alone.
  const requested = process.env["VIOLETTE_REAL_PROVIDER_SMOKE"] === "1";
  entries.push(
    makeEntry({
      id: "SEC-REAL-PROVIDER-SMOKE",
      title: "Optional real-provider smoke with externally supplied credentials",
      layer: "security",
      mode: "real",
      status: "NOT_RUN",
      owners: ["A4", "A6"],
      requirement:
        "A6 objective 5 — real-provider smoke only with explicit credentials; otherwise NOT_RUN",
      reason: requested
        ? "LIVE_PROVIDER_SMOKE=NOT_RUN — VIOLETTE_REAL_PROVIDER_SMOKE=1 was requested, but no deliberately supplied external-provider credentials/adapter were provided; the request was not executed and is NOT_RUN, never PASS"
        : "LIVE_PROVIDER_SMOKE=NOT_RUN — no external-provider credentials were supplied; deterministic local mock provider only",
      blocking: false,
      evidence: [],
    }),
  );

  return {
    entries,
    profiles,
    findings: profiles.flatMap((profile) => profile.findings),
  };
}

/** Recursive walk used only for secret hygiene; generated trees are skipped. */
function walkAllFiles(root: string, skip: ReadonlySet<string>, depth = 0): string[] {
  if (!existsSync(root) || depth > 10) return [];
  const results: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const absolute = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (skip.has(entry.name)) continue;
      results.push(...walkAllFiles(absolute, skip, depth + 1));
    } else if (entry.isFile()) {
      results.push(absolute);
    }
  }
  return results;
}
