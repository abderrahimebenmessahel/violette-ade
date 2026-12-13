/**
 * Static guard for the contract pack's security defaults.
 *
 * This is deliberately conservative and source-level. It is not a substitute
 * for dependency review or runtime sandboxing; it catches the regressions that
 * the pivot decision explicitly forbids: vendor imports, hidden network
 * egress, shell execution, and credential reads from the environment.
 *
 * One exemption exists: `rpc-client.ts` is the conformance harness that creates
 * the real child-process boundary. It spawns the fixed sidecar with
 * `shell: false`, and a dedicated test asserts that shape. The tool surface
 * still has no shell.
 */
export interface SourceFile {
  path: string;
  text: string;
}

export type ViolationKind =
  | "forbidden_import"
  | "network_global"
  | "env_secret"
  | "secret_literal"
  | "shell_exec";

export interface GuardViolation {
  path: string;
  line: number;
  kind: ViolationKind;
  match: string;
}

const FORBIDDEN_MODULE_PREFIXES = ["node:http", "node:https", "node:net", "node:tls", "node:dgram", "node:dns", "node:child_process"];
const FORBIDDEN_MODULES = new Set(["undici", "axios", "node-fetch", "got", "request"]);
const FORBIDDEN_SUBSTRINGS = ["polycode-reference", "vendor/polycode", "@theia/"];

const SECRET_PATTERNS: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  { kind: "openai", pattern: /sk-[A-Za-z0-9_-]{16,}/ },
  { kind: "aws", pattern: /AKIA[0-9A-Z]{16}/ },
  { kind: "github", pattern: /gh[pousr]_[A-Za-z0-9]{20,}/ },
  { kind: "slack", pattern: /xox[baprs]-[A-Za-z0-9-]{10,}/ },
  { kind: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { kind: "bearer", pattern: /Bearer\s+[A-Za-z0-9._-]{20,}/ },
];

const SECRET_ENV_PATTERN =
  /process\.env(?:\.|\[\s*["'])([A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|ANTHROPIC|OPENAI|GROQ)[A-Z0-9_]*)/;
const IMPORT_FROM_PATTERN = /\bfrom\s*["']([^"']+)["']/;
const REQUIRE_PATTERN = /\brequire\s*\(\s*["']([^"']+)["']/;
const DYNAMIC_IMPORT_PATTERN = /\bimport\s*\(\s*["']([^"']+)["']/;
const PROCESS_BOUNDARY_HARNESS = /(?:^|[\\/])rpc-client\.ts$/;

export function scanSourceFiles(files: readonly SourceFile[]): GuardViolation[] {
  const violations: GuardViolation[] = [];
  for (const file of files) violations.push(...scanSourceText(file.path, file.text));
  return violations;
}

export function scanSourceText(path: string, text: string): GuardViolation[] {
  const violations: GuardViolation[] = [];
  const isProcessBoundaryHarness = PROCESS_BOUNDARY_HARNESS.test(path);
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const lineNumber = index + 1;

    for (const pattern of [IMPORT_FROM_PATTERN, REQUIRE_PATTERN, DYNAMIC_IMPORT_PATTERN]) {
      const match = pattern.exec(line);
      const specifier = match?.[1];
      if (specifier === undefined) continue;
      if (
        isProcessBoundaryHarness &&
        (specifier === "node:child_process" || specifier === "child_process")
      ) {
        continue;
      }
      if (isForbiddenModule(specifier)) {
        violations.push({ path, line: lineNumber, kind: "forbidden_import", match: specifier });
      }
    }

    if (/\bfetch\s*\(/.test(line)) {
      violations.push({ path, line: lineNumber, kind: "network_global", match: "fetch(" });
    }

    const envMatch = SECRET_ENV_PATTERN.exec(line);
    if (envMatch !== null) {
      violations.push({ path, line: lineNumber, kind: "env_secret", match: envMatch[1] ?? envMatch[0] });
    }

    if (
      !isProcessBoundaryHarness &&
      (/\b(?:execSync|spawnSync|execFileSync)\s*\(/.test(line) || /\bchild_process\b/.test(line))
    ) {
      violations.push({ path, line: lineNumber, kind: "shell_exec", match: "child_process" });
    }

    for (const secret of SECRET_PATTERNS) {
      const match = secret.pattern.exec(line);
      if (match !== null) {
        violations.push({
          path,
          line: lineNumber,
          kind: "secret_literal",
          match: `[${secret.kind} redacted]`,
        });
      }
    }
  }
  return violations;
}

function isForbiddenModule(specifier: string): boolean {
  if (FORBIDDEN_MODULES.has(specifier)) return true;
  if (FORBIDDEN_MODULE_PREFIXES.some((prefix) => specifier === prefix || specifier.startsWith(`${prefix}/`))) {
    return true;
  }
  return FORBIDDEN_SUBSTRINGS.some((entry) => specifier.includes(entry));
}

export interface SecretFinding {
  kind: string;
  index: number;
}

export function findSecretLikeStrings(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const secret of SECRET_PATTERNS) {
    const flags = secret.pattern.flags.includes("g") ? secret.pattern.flags : `${secret.pattern.flags}g`;
    const pattern = new RegExp(secret.pattern.source, flags);
    for (const match of text.matchAll(pattern)) {
      findings.push({ kind: secret.kind, index: match.index ?? 0 });
    }
  }
  return findings;
}

export function assertNoSecretLikeStrings(text: string, context: string): void {
  const findings = findSecretLikeStrings(text);
  if (findings.length > 0) {
    throw new Error(
      `${context} contains secret-like material: ${findings.map((entry) => entry.kind).join(", ")}`,
    );
  }
}
