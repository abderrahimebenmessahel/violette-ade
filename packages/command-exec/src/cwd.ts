import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  COMMAND_MAX_COMMAND_BYTES,
  COMMAND_MAX_TIMEOUT_MS,
  COMMAND_MIN_TIMEOUT_MS,
  COMMAND_SINGLE_LINE_PATTERN,
  isVioletteError,
  normalizeCommandCwd,
  violetteError,
  type NormalizedCommandToolArguments,
  type VioletteError,
} from "@violette/contracts";

const SINGLE_LINE_PATTERN = new RegExp(COMMAND_SINGLE_LINE_PATTERN, "u");

export interface CommandArgumentsValidationSuccess {
  ok: true;
  arguments: NormalizedCommandToolArguments;
}

export interface CommandPreflightFailure {
  ok: false;
  error: VioletteError;
}

export type CommandArgumentsValidationResult =
  | CommandArgumentsValidationSuccess
  | CommandPreflightFailure;

export interface CommandCwdPreflightSuccess {
  ok: true;
  /** Real path of the task worktree root. */
  worktreeRootReal: string;
  /** Real path of the resolved cwd directory inside the worktree. */
  resolvedCwd: string;
  /** Filesystem identity (`dev:ino`) of the real worktree root. */
  worktreeRootIdentity: string;
  /** Filesystem identity (`dev:ino`) of the resolved cwd directory. */
  cwdIdentity: string;
  /** Normalized project-relative cwd ("." for worktree root). */
  targetPath: string;
}

export type CommandCwdPreflightResult =
  | CommandCwdPreflightSuccess
  | CommandPreflightFailure;

export interface CommandExecutionPreflightSuccess extends CommandCwdPreflightSuccess {
  arguments: NormalizedCommandToolArguments;
}

export type CommandExecutionPreflightResult =
  | CommandExecutionPreflightSuccess
  | CommandPreflightFailure;

/** Internal raw resolution result used for preflight and revalidation. */
export type CommandCwdResolutionRaw =
  | {
      ok: true;
      worktreeRootReal: string;
      resolvedCwd: string;
      worktreeRootIdentity: string;
      cwdIdentity: string;
    }
  | {
      ok: false;
      kind:
        | "invalid_root"
        | "invalid_cwd"
        | "missing"
        | "not_directory"
        | "escape"
        | "io";
      message: string;
    };

function pathsEqualForPlatform(
  left: string,
  right: string,
  platform: NodeJS.Platform,
): boolean {
  return platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

export function commandPathsEqual(
  left: string,
  right: string,
  platform: NodeJS.Platform,
): boolean {
  return pathsEqualForPlatform(left, right, platform);
}

function insideRoot(
  root: string,
  candidate: string,
  platform: NodeJS.Platform,
): boolean {
  const left = platform === "win32" ? root.toLowerCase() : root;
  const right = platform === "win32" ? candidate.toLowerCase() : candidate;
  const rel = relative(left, right);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

/**
 * Defensive validation of already-normalized command arguments. The executor
 * receives normalized arguments from the approved proposal, but re-checks the
 * single-line/control-character/UTF-8-byte/timeout/cwd rules before spawning.
 * Never echoes the command text in an error message.
 */
export function validateCommandExecutionArguments(
  input: unknown,
): CommandArgumentsValidationResult {
  if (typeof input !== "object" || input === null) {
    return {
      ok: false,
      error: violetteError("INVALID_PARAMS", "command arguments must be an object"),
    };
  }
  const candidate = input as Record<string, unknown>;
  const command = candidate.command;
  if (typeof command !== "string" || command.length === 0) {
    return {
      ok: false,
      error: violetteError("INVALID_PARAMS", "command must be a non-empty string"),
    };
  }
  if (Buffer.byteLength(command, "utf8") > COMMAND_MAX_COMMAND_BYTES) {
    return {
      ok: false,
      error: violetteError(
        "INVALID_PARAMS",
        "command exceeds the 8192 UTF-8 byte limit",
      ),
    };
  }
  if (!SINGLE_LINE_PATTERN.test(command)) {
    return {
      ok: false,
      error: violetteError(
        "INVALID_PARAMS",
        "command must be single-line without control, separator, or bidi characters",
      ),
    };
  }

  const rawCwd = candidate.cwd;
  if (typeof rawCwd !== "string") {
    return {
      ok: false,
      error: violetteError("INVALID_PARAMS", "cwd must be a string"),
    };
  }
  let normalizedCwd: string;
  try {
    normalizedCwd = normalizeCommandCwd(rawCwd);
  } catch (error) {
    if (isVioletteError(error)) return { ok: false, error };
    throw error;
  }
  if (normalizedCwd !== rawCwd) {
    return {
      ok: false,
      error: violetteError("INVALID_PARAMS", "cwd must be normalized"),
    };
  }

  const timeoutMs = candidate.timeoutMs;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < COMMAND_MIN_TIMEOUT_MS ||
    timeoutMs > COMMAND_MAX_TIMEOUT_MS
  ) {
    return {
      ok: false,
      error: violetteError(
        "INVALID_PARAMS",
        "timeoutMs must be an integer between 1000 and 600000",
      ),
    };
  }

  return {
    ok: true,
    arguments: {
      command,
      cwd: normalizedCwd,
      timeoutMs,
    },
  };
}

async function resolveCwdRaw(
  worktreeRoot: string,
  cwd: string,
  platform: NodeJS.Platform,
): Promise<CommandCwdResolutionRaw> {
  if (typeof worktreeRoot !== "string" || worktreeRoot.length === 0) {
    return { ok: false, kind: "invalid_root", message: "worktree root is required" };
  }
  if (typeof cwd !== "string" || cwd.length === 0) {
    return { ok: false, kind: "invalid_cwd", message: "cwd must be a non-empty string" };
  }

  const rootLexical = resolve(worktreeRoot);
  let rootReal: string;
  try {
    rootReal = await realpath(rootLexical);
  } catch {
    return {
      ok: false,
      kind: "invalid_root",
      message: "worktree root is not accessible",
    };
  }
  let rootIdentity: string;
  try {
    const rootInfo = await stat(rootReal, { bigint: true });
    if (!rootInfo.isDirectory()) {
      return {
        ok: false,
        kind: "invalid_root",
        message: "worktree root is not a directory",
      };
    }
    rootIdentity = `${rootInfo.dev}:${rootInfo.ino}`;
  } catch {
    return {
      ok: false,
      kind: "invalid_root",
      message: "worktree root is not accessible",
    };
  }

  const lexical =
    cwd === "." ? rootReal : resolve(rootReal, ...cwd.split("/"));
  if (!insideRoot(rootReal, lexical, platform)) {
    return {
      ok: false,
      kind: "escape",
      message: "cwd escapes the worktree root",
    };
  }

  let targetReal: string;
  try {
    targetReal = await realpath(lexical);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        ok: false,
        kind: "missing",
        message: "cwd directory does not exist",
      };
    }
    return { ok: false, kind: "io", message: "cwd could not be resolved" };
  }
  if (!insideRoot(rootReal, targetReal, platform)) {
    return {
      ok: false,
      kind: "escape",
      message: "cwd resolves outside the worktree root",
    };
  }

  let cwdIdentity: string;
  try {
    const targetInfo = await stat(targetReal, { bigint: true });
    if (!targetInfo.isDirectory()) {
      return {
        ok: false,
        kind: "not_directory",
        message: "cwd target is not a directory",
      };
    }
    cwdIdentity = `${targetInfo.dev}:${targetInfo.ino}`;
  } catch {
    return { ok: false, kind: "missing", message: "cwd directory does not exist" };
  }

  return {
    ok: true,
    worktreeRootReal: rootReal,
    resolvedCwd: targetReal,
    worktreeRootIdentity: rootIdentity,
    cwdIdentity,
  };
}

function mapPreflightError(
  failure: Extract<CommandCwdResolutionRaw, { ok: false }>,
): VioletteError {
  switch (failure.kind) {
    case "escape":
      return violetteError("PATH_ESCAPE", failure.message);
    case "not_directory":
      return violetteError("TARGET_NOT_FILE", failure.message);
    case "missing":
      return violetteError("INVALID_PARAMS", failure.message);
    case "invalid_root":
    case "invalid_cwd":
    case "io":
      return violetteError("INVALID_PARAMS", failure.message);
  }
}

/**
 * Resolve a normalized command cwd inside the task worktree before spawn.
 * Requires the worktree root and cwd target to exist as real directories and
 * the real cwd to remain inside the real worktree root. Escaping links are
 * `PATH_ESCAPE`; a file target is `TARGET_NOT_FILE`; a missing directory is
 * `INVALID_PARAMS`.
 */
export async function resolveCommandWorkingDirectory(input: {
  worktreeRoot: string;
  cwd: string;
  platform?: NodeJS.Platform;
}): Promise<CommandCwdPreflightResult> {
  const platform = input.platform ?? process.platform;
  if (typeof input.cwd !== "string") {
    return {
      ok: false,
      error: violetteError("INVALID_PARAMS", "cwd must be a string"),
    };
  }
  let normalized: string;
  try {
    normalized = normalizeCommandCwd(input.cwd);
  } catch (error) {
    if (isVioletteError(error)) return { ok: false, error };
    throw error;
  }
  if (normalized !== input.cwd) {
    return {
      ok: false,
      error: violetteError("INVALID_PARAMS", "cwd must be normalized"),
    };
  }
  const raw = await resolveCwdRaw(input.worktreeRoot, normalized, platform);
  if (!raw.ok) return { ok: false, error: mapPreflightError(raw) };
  return {
    ok: true,
    worktreeRootReal: raw.worktreeRootReal,
    resolvedCwd: raw.resolvedCwd,
    worktreeRootIdentity: raw.worktreeRootIdentity,
    cwdIdentity: raw.cwdIdentity,
    targetPath: normalized,
  };
}

/**
 * Full pre-spawn preflight: arguments (single-line/limits) plus realpath cwd
 * resolution inside the worktree. Hosts call this from `ToolGateway.begin`
 * before `tool.started`; a failure becomes
 * `{ status: "rejected", error, stage: "preflight", sideEffectPossible: false }`.
 */
export async function preflightCommandExecution(input: {
  worktreeRoot: string;
  arguments: unknown;
  platform?: NodeJS.Platform;
}): Promise<CommandExecutionPreflightResult> {
  const validation = validateCommandExecutionArguments(input.arguments);
  if (!validation.ok) return validation;
  const platform = input.platform ?? process.platform;
  const raw = await resolveCwdRaw(
    input.worktreeRoot,
    validation.arguments.cwd,
    platform,
  );
  if (!raw.ok) return { ok: false, error: mapPreflightError(raw) };
  return {
    ok: true,
    worktreeRootReal: raw.worktreeRootReal,
    resolvedCwd: raw.resolvedCwd,
    worktreeRootIdentity: raw.worktreeRootIdentity,
    cwdIdentity: raw.cwdIdentity,
    targetPath: validation.arguments.cwd,
    arguments: validation.arguments,
  };
}

/**
 * Re-resolve the cwd immediately before spawn. Returns a typed failure when
 * the worktree root/cwd disappeared, stopped being a directory, changed its
 * real path, or now resolves outside the root.
 */
export async function revalidateCommandWorkingDirectory(input: {
  worktreeRoot: string;
  cwd: string;
  expectedRootReal: string;
  expectedResolvedCwd: string;
  expectedRootIdentity: string;
  expectedCwdIdentity: string;
  platform: NodeJS.Platform;
}): Promise<{ ok: true } | CommandPreflightFailure> {
  const raw = await resolveCwdRaw(
    input.worktreeRoot,
    input.cwd,
    input.platform,
  );
  if (!raw.ok) {
    if (raw.kind === "escape") {
      return {
        ok: false,
        error: violetteError("PATH_ESCAPE", "cwd resolves outside the worktree root"),
      };
    }
    return {
      ok: false,
      error: violetteError("PATH_CHANGED", "cwd changed before spawn"),
    };
  }
  if (
    !pathsEqualForPlatform(
      raw.worktreeRootReal,
      input.expectedRootReal,
      input.platform,
    ) ||
    !pathsEqualForPlatform(
      raw.resolvedCwd,
      input.expectedResolvedCwd,
      input.platform,
    ) ||
    raw.worktreeRootIdentity !== input.expectedRootIdentity ||
    raw.cwdIdentity !== input.expectedCwdIdentity
  ) {
    return {
      ok: false,
      error: violetteError("PATH_CHANGED", "cwd changed before spawn"),
    };
  }
  return { ok: true };
}
