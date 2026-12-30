/**
 * Exhaustive child environment allowlist (ADR-0006 §4.1, frozen contract
 * 2.1.0 §6). Only these inherited variables are passed; everything else is
 * dropped, including every VIOLETTE_ and NOVAADE_ variable, provider,
 * automation/cloud credential patterns, proxy variables, npm_config_,
 * SSH_AUTH_SOCK, GPG_AGENT_INFO, NODE_OPTIONS, and other agent/socket
 * variables.
 *
 * Matching is exact on POSIX and case-insensitive on Windows. The child
 * environment is built fresh from this list; `process.env` is never spread.
 */
export const COMMAND_ENV_ALLOWLIST_WINDOWS = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "WINDIR",
  "SystemDrive",
  "ComSpec",
  "USERPROFILE",
  "USERNAME",
  "USERDOMAIN",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
] as const;

export const COMMAND_ENV_ALLOWLIST_POSIX = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
] as const;

export type WindowsEnvName = (typeof COMMAND_ENV_ALLOWLIST_WINDOWS)[number];
export type PosixEnvName = (typeof COMMAND_ENV_ALLOWLIST_POSIX)[number];

export function allowlistForPlatform(
  platform: NodeJS.Platform,
): readonly string[] {
  return platform === "win32"
    ? COMMAND_ENV_ALLOWLIST_WINDOWS
    : COMMAND_ENV_ALLOWLIST_POSIX;
}

/**
 * Build a fresh child environment containing only allowlisted variables that
 * exist in `hostEnv`. On Windows the lookup is case-insensitive (host `Path`
 * / `systemroot` satisfy `PATH` / `SystemRoot`) and values are emitted under
 * the canonical allowlist names. POSIX matching is exact.
 */
export function buildChildEnvironment(
  platform: NodeJS.Platform,
  hostEnv: NodeJS.ProcessEnv,
): Record<string, string> {
  const result: Record<string, string> = {};
  const entries = Object.entries(hostEnv).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );

  if (platform === "win32") {
    for (const name of COMMAND_ENV_ALLOWLIST_WINDOWS) {
      const exact = entries.find(([key]) => key === name);
      const match =
        exact ??
        entries.find(([key]) => key.toLowerCase() === name.toLowerCase());
      if (match !== undefined) result[name] = match[1];
    }
    return result;
  }

  for (const name of COMMAND_ENV_ALLOWLIST_POSIX) {
    const match = entries.find(([key]) => key === name);
    if (match !== undefined) result[name] = match[1];
  }
  return result;
}
