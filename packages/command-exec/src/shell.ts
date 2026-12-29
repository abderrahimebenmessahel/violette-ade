import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { win32 as pathWin32 } from "node:path";

/**
 * Thrown when the fixed shell cannot be resolved or its path cannot be passed
 * byte-exactly under the frozen argv recipe. The executor maps this to the
 * typed `COMMAND_SPAWN_FAILED` outcome (stage `pre_start`).
 */
export class CommandShellError extends Error {
  readonly code = "COMMAND_SPAWN_FAILED" as const;

  constructor(message: string) {
    super(message);
    this.name = "CommandShellError";
  }
}

export type CommandShellName = "cmd.exe" | "sh";

export function shellNameForPlatform(platform: NodeJS.Platform): CommandShellName {
  return platform === "win32" ? "cmd.exe" : "sh";
}

/**
 * Exact Windows `cmd.exe` operand (ADR-0006 §4.1, normative):
 *
 *   `/d /s /c ` followed by `command` wrapped in one outer pair of double
 *   quotes, with no escaping or rewriting of embedded bytes.
 */
export function buildWindowsCmdOperand(command: string): string {
  return `/d /s /c "${command}"`;
}

function hostSystemRootFromProcessEnv(): string | null {
  const entries = Object.entries(process.env);
  const exact = entries.find(([key]) => key === "SystemRoot");
  if (exact !== undefined && typeof exact[1] === "string") return exact[1];
  for (const [key, value] of entries) {
    if (typeof value === "string" && key.toLowerCase() === "systemroot") return value;
  }
  return null;
}

/**
 * Resolve `%SystemRoot%` from a host environment (case-insensitive).
 * Returns null when absent or empty.
 */
export function resolveSystemRootFromEnv(hostEnv: NodeJS.ProcessEnv): string | null {
  const entries = Object.entries(hostEnv);
  const exact = entries.find(([key]) => key === "SystemRoot");
  if (exact !== undefined && typeof exact[1] === "string" && exact[1].length > 0) {
    return exact[1];
  }
  for (const [key, value] of entries) {
    if (typeof value === "string" && value.length > 0 && key.toLowerCase() === "systemroot") {
      return value;
    }
  }
  return null;
}

/**
 * Pure helper: build the exact Windows argv tuple `[cmdPath, [cmdOperand]]`
 * from `%SystemRoot%\System32\cmd.exe`. Fails closed with
 * {@link CommandShellError} when `SystemRoot` is unavailable, is not an
 * absolute Windows path, or the resolved path contains whitespace/quote
 * characters (it cannot be passed verbatim under `windowsVerbatimArguments`).
 *
 * The helper never trims, normalizes, or re-encodes `command`.
 */
export function buildWindowsCmdArgv(
  command: string,
  systemRoot?: string,
): [string, [string]] {
  const root = systemRoot ?? hostSystemRootFromProcessEnv();
  if (root === null || root.length === 0) {
    throw new CommandShellError("SystemRoot is unavailable for the fixed Windows shell");
  }
  if (!pathWin32.isAbsolute(root)) {
    throw new CommandShellError("SystemRoot is not an absolute Windows path");
  }
  const cmdPath = pathWin32.join(root, "System32", "cmd.exe");
  // Whitespace or quote characters cannot be represented byte-exactly by the
  // single verbatim operand; control characters are refused for the same
  // fail-closed reason.
  if (/[\s"\u0000-\u001f\u007f]/.test(cmdPath)) {
    throw new CommandShellError("resolved cmd.exe path cannot be passed verbatim");
  }
  return [cmdPath, [buildWindowsCmdOperand(command)]];
}

/**
 * POSIX fixed shell argv: `/bin/sh -c <command>` with the command as the
 * exact third argv element (no shell concatenation by the runtime).
 */
export function buildPosixShArgv(command: string): [string, [string, string]] {
  return ["/bin/sh", ["-c", command]];
}

/** True when the resolved shell file exists and is executable. */
export async function isShellAvailable(
  shellPath: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  try {
    const info = await stat(shellPath);
    if (!info.isFile()) return false;
    await access(
      shellPath,
      platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}
